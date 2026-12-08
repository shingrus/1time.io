package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/go-redis/redis"
)

const FILE_STORAGE_DIR_VAR = "FILE_STORAGE_DIR"

type StoredMessage struct {
	Encrypted bool   `json:"encrypted"`
	Message   string `json:"message"`
	HashedKey string `json:"hashedKey"`
	// Views is the number of reads remaining. 0 (legacy records) or 1 means
	// single view, N > 1 means N reads left.
	Views int `json:"views,omitempty"`
	// Version selects how HashedKey is compared. 0 (every record written before
	// the v3 rollout) means HashedKey is the read token itself; secretSchemeV3
	// means it is SHA-256 of that token. See tokenMatchesStored.
	Version int `json:"v,omitempty"`
	// BurnTokenHash is SHA-256 of the sender's burn token; empty means the secret cannot be burned.
	BurnTokenHash string `json:"burnTokenHash,omitempty"`
}

// maxViews caps the per-secret view count accepted by the API. It also bounds
// how many times a single stored ciphertext can be retrieved, so there is no
// unbounded-download ("unlimited views") amplification vector.
const maxViews = 10

type StoredFile struct {
	Encrypted bool   `json:"encrypted"`
	FileUri   string `json:"fileUri"`
	HashedKey string `json:"hashedKey"`
	// Views is the number of downloads remaining. Missing/0 and 1 both mean
	// the legacy single-download behaviour.
	Views int `json:"views,omitempty"`
	// Version selects how HashedKey is compared; see StoredMessage.Version.
	Version       int    `json:"v,omitempty"`
	BurnTokenHash string `json:"burnTokenHash,omitempty"`
}

// apiVersion identifies the HTTP API surface exposed under /api/.
const apiVersion = 1

// supportedSaveSchemes lists what resolveSaveScheme accepts, newest last, for
// /api/ss.
func supportedSaveSchemes() []int {
	return []int{0, secretSchemeV3}
}

func isValidOptionalHash(hash string) bool {
	return hash == "" || isValidHashedKey(hash)
}

// resolveSaveScheme decides what a save request wants stored and under which
// scheme, for both the JSON text path and the multipart file path.
func resolveSaveScheme(legacyHashedKey, readTokenHash string, version int) (stored string, scheme int, ok bool) {
	switch version {
	case secretSchemeV3:
		if legacyHashedKey != "" {
			return "", 0, false
		}

		if !isValidHashedKey(readTokenHash) {
			return "", 0, false
		}

		return readTokenHash, secretSchemeV3, true

	case 0:
		// Shape-checked like the v3 branch, not merely non-empty. The read path
		// runs isValidHashedKey before it will look at anything, so a legacy save
		// carrying a malformed key would store a secret that can never be read.
		// Better to refuse it here than to hand back a link that is already dead.
		if readTokenHash != "" || !isValidHashedKey(legacyHashedKey) {
			return "", 0, false
		}

		return legacyHashedKey, 0, true

	default:
		return "", 0, false
	}
}

const clientIDSaveVersion = 4

// Wire version 4 stores a v3 record: only the id comes from the client.
func resolveClientIDSave(id string, version int) (schemeVersion, clientDay int, ok bool) {
	if id == "" {
		return version, 0, true
	}
	if version != clientIDSaveVersion || !isValidClientID(id) {
		return 0, 0, false
	}
	clientDay, _ = parseExpiryDay(id[:expiryCodeLen])
	return secretSchemeV3, clientDay, true
}

const (
	// Cloudflare's Free plan drops request bodies over 100 MiB at the edge, so a
	// single-request (multipart) upload is pinned to that. Keep nginx's
	// client_max_body_size equal to this (100m).
	maxFileUploadBodyBytes = 100 * 1024 * 1024
	// fileUploadOverheadBytes reserves room for the AES-GCM IV and tag, multipart
	// boundaries and the form fields; the real overhead is under 1 KiB.
	fileUploadOverheadBytes = 64 * 1024
	// maxFileSize is the limit on the ORIGINAL plaintext file, matched by
	// Constants.maxFileSizeBytes on the frontend. The server only sees ciphertext.
	// Chunked uploads are not bound by the single-request cap above.
	maxFileSize        = 250*1024*1024 - fileUploadOverheadBytes
	maxMultipartMemory = 4 * 1024 * 1024
	// Slice i lands at i*fileChunkBytes; must equal CHUNK_BYTES (fileUpload.js) and fileChunkBytes (cli/lib.mjs).
	fileChunkBytes = 4 * 1024 * 1024
	maxFileChunks  = (maxFileSize + fileUploadOverheadBytes + fileChunkBytes - 1) / fileChunkBytes
)
const maxFileViews = 10

// maxStatusIDs bounds how many ids /api/secretStatus will check per request.
const maxStatusIDs = 128

// maxStatusBodyBytes caps the /api/secretStatus request body. 128 ids of 22
const maxStatusBodyBytes = 8 * 1024

// maxSaveSecretBodyBytes caps the /api/saveSecret request body. base64url adds ~4/3 expansion on top of AES-GCM
const maxSaveSecretBodyBytes = 25 * 1024 * 1024

// maxLookupBodyBytes caps the small JSON bodies of the lookup endpoints
const maxLookupBodyBytes = 1024

// maxRequestNoteLen: the real maximum is 80 three-byte characters (240 bytes + 16-byte tag = 342 chars, plus IV and '.' = 359); capped at 400.
const maxRequestNoteLen = 400

// A 12-byte IV is 16 base64url characters; the shortest ciphertext is the 16-byte GCM tag, 22 characters.
const (
	noteIVLen            = 16
	noteMinCiphertextLen = 22
)

var fileStorageDir = os.Getenv("FILE_STORAGE_DIR")

var (
	saveToStorageFunc = saveToStorage
	saveRequestFunc   = saveRequest
	answerRequestFunc = answerRequest
	cancelRequestFunc = cancelRequest
	burnFunc          = func(storeKey, burnToken string) (string, error) {
		return burnRecord(getRedisClient(), storeKey, burnToken)
	}
	consumeMessageFromStorageFunc = consumeMessageFromStorage
	reserveFileDownloadFunc       = reserveFileDownload
	claimClientIDFunc             = claimClientIDWithClient
	setFileRecordFunc             = func(storeKey string, value interface{}, ttl time.Duration) (bool, error) {
		return getRedisClient().SetNX(getFileStoreKey(storeKey), value, ttl).Result()
	}
	incrementStoredFileCountersFunc = incrementStoredFileCounters
	secretsExistFunc                = secretsExist
	requestsPendingFunc             = requestsPending
	requestNotesFunc                = requestNotes
	fileUploadRedisFunc             = getRedisClient
	publishFileUploadFunc           = publishFileUpload
	chunkClockFunc                  = time.Now
)

func apiSaveSecret(r *http.Request) (responseCode int, response []byte) {
	responseCode = 200

	jResponse := struct {
		Status string `json:"status"`
		NewId  string `json:"newId"`
	}{
		Status: "error",
		NewId:  "0",
	}

	r.Body = http.MaxBytesReader(nil, r.Body, maxSaveSecretBodyBytes)

	// Unknown fields are ignored on purpose (encoding/json's default), so a
	// later addition needs no version bump here.
	var payload struct {
		SecretMessage string `json:"secretMessage"`
		HashedKey     string `json:"hashedKey"`
		ReadTokenHash string `json:"readTokenHash"`
		BurnTokenHash string `json:"burnTokenHash"`
		Version       int    `json:"v"`
		Duration      int    `json:"duration"`
		Views         int    `json:"views"`
		Id            string `json:"id"`
	}
	dec := json.NewDecoder(r.Body)

	if dec.More() {
		err := dec.Decode(&payload)
		if err == nil {
			schemeVersion, clientDay, idOK := resolveClientIDSave(payload.Id, payload.Version)
			readTokenHash, scheme, schemeOK := resolveSaveScheme(payload.HashedKey, payload.ReadTokenHash, schemeVersion)
			if len(payload.SecretMessage) > 0 && idOK && schemeOK && isValidOptionalHash(payload.BurnTokenHash) {

				newMessage := StoredMessage{
					Encrypted:     true,
					Message:       payload.SecretMessage,
					HashedKey:     readTokenHash,
					Version:       scheme,
					BurnTokenHash: payload.BurnTokenHash,
				}

				views := min(max(payload.Views, 1), maxViews)
				// Single view stays 0 so default records match the legacy shape.
				if views != 1 {
					newMessage.Views = views
				}

				if payload.Duration <= 0 || payload.Duration > maxDuration {
					payload.Duration = defaultDuration
				}

				if DEBUG {
					log.Printf("payload -> storage: %v, stored key: %v, scheme: %v, Duration: %v\n", payload.SecretMessage, readTokenHash, scheme, payload.Duration)
				}
				valueToStore, _ := json.Marshal(newMessage)
				if payload.Id != "" {
					if !expiryDayMatches(clientDay, time.Now(), payload.Duration) {
						jResponse.Status = "clock"
						response, _ = json.Marshal(jResponse)
						return
					}

					status, claimErr := claimClientIDFunc(getRedisClient(), payload.Id, getStoreKey(payload.Id), valueToStore, time.Duration(payload.Duration)*time.Second)
					if claimErr == nil {
						jResponse.Status = status
						if status == "ok" {
							jResponse.NewId = payload.Id
							if statsErr := incrementStoredSecretCountersFunc(views, time.Now().UTC()); statsErr != nil {
								log.Printf("incrementStoredSecretCounters error: %v", statsErr)
							}
						}
					} else if errors.Is(claimErr, errConsumeMessageContention) {
						responseCode = http.StatusServiceUnavailable
						jResponse.Status = "retry"
					} else {
						log.Println(claimErr)
					}
					response, _ = json.Marshal(jResponse)
					return
				}
				storeKey, err := saveToStorageFunc(valueToStore, time.Duration(payload.Duration)*time.Second, views)
				if err == nil {
					jResponse.NewId = storeKey
					jResponse.Status = "ok"
				} else {
					log.Println(err)
				}

			}
		} else {
			log.Println(err)
		}
		// log.Printf("Got payload: %v\n", payload)
	}
	response, _ = json.Marshal(jResponse)
	return
}

func apiRequestSecret(r *http.Request) (responseCode int, response []byte) {
	responseCode = 200

	jResponse := struct {
		Status string `json:"status"`
		NewId  string `json:"newId"`
	}{
		Status: "error",
		NewId:  "0",
	}

	r.Body = http.MaxBytesReader(nil, r.Body, maxLookupBodyBytes)

	var payload struct {
		Id              string `json:"id"`
		ReadTokenHash   string `json:"readTokenHash"`
		AnswerTokenHash string `json:"answerTokenHash"`
		Duration        int    `json:"duration"`
		Expiry          string `json:"expiry"`
		Cancel          string `json:"cancel"`
		Note            string `json:"note"`
	}
	dec := json.NewDecoder(r.Body)

	if dec.More() {
		if err := dec.Decode(&payload); err == nil {
			if payload.Cancel != "" {
				if isValidRequestID(payload.Id) && isValidHashedKey(payload.Cancel) {
					status, cancelErr := cancelRequestFunc(payload.Id, payload.Cancel)
					if cancelErr == nil {
						jResponse.Status = status
					} else if errors.Is(cancelErr, errConsumeMessageContention) {
						responseCode = http.StatusServiceUnavailable
						jResponse.Status = "retry"
					} else {
						log.Println(cancelErr)
					}
				}
				response, _ = json.Marshal(jResponse)
				return
			}
			clientDay, expiryOK := parseExpiryDay(payload.Expiry)
			if isValidRequestID(payload.Id) && isValidHashedKey(payload.ReadTokenHash) && isValidHashedKey(payload.AnswerTokenHash) && expiryOK && isValidRequestNote(payload.Note) {
				if payload.Duration <= 0 || payload.Duration > maxRequestDuration {
					payload.Duration = defaultDuration
				}
				if !expiryDayMatches(clientDay, time.Now(), payload.Duration) {
					jResponse.Status = "clock"
					response, _ = json.Marshal(jResponse)
					return
				}

				status, err := saveRequestFunc(payload.Id, SecretRequest{
					ReadTokenHash:   payload.ReadTokenHash,
					AnswerTokenHash: payload.AnswerTokenHash,
					Duration:        payload.Duration,
					Note:            payload.Note,
				})
				if err == nil {
					jResponse.Status = status
					if status == "ok" {
						jResponse.NewId = payload.Id
						appStats.Record(requestCounter, "created")
					}
				} else if errors.Is(err, errConsumeMessageContention) {
					responseCode = http.StatusServiceUnavailable
					jResponse.Status = "retry"
				} else {
					log.Println(err)
				}
			}
		} else {
			log.Println(err)
		}
	}

	response, _ = json.Marshal(jResponse)
	return
}

func apiAnswerRequest(r *http.Request) (responseCode int, response []byte) {
	responseCode = 200

	jResponse := struct {
		Status    string `json:"status"`
		ExpiresIn int    `json:"expiresIn,omitempty"`
	}{
		Status: "error",
	}

	r.Body = http.MaxBytesReader(nil, r.Body, maxSaveSecretBodyBytes)

	var payload struct {
		Id            string `json:"id"`
		AnswerToken   string `json:"answerToken"`
		SecretMessage string `json:"secretMessage"`
	}
	dec := json.NewDecoder(r.Body)

	if dec.More() {
		if err := dec.Decode(&payload); err == nil {
			if !isValidRequestID(payload.Id) {
				jResponse.Status = "no message"
			} else if !isValidHashedKey(payload.AnswerToken) {
				jResponse.Status = "wrong key"
			} else if len(payload.SecretMessage) > 0 {
				status, expiresIn, err := answerRequestFunc(payload.Id, payload.AnswerToken, payload.SecretMessage)
				if err == nil {
					jResponse.Status = status
					if status == "ok" {
						jResponse.ExpiresIn = expiresIn
						appStats.Record(requestCounter, "answered")
					}
				} else if errors.Is(err, errConsumeMessageContention) {
					responseCode = http.StatusServiceUnavailable
					jResponse.Status = "retry"
				} else {
					log.Println(err)
				}
			}
		} else {
			log.Println(err)
		}
	}

	response, _ = json.Marshal(jResponse)
	return
}

func apiBurn(r *http.Request) (responseCode int, response []byte) {
	responseCode = 200

	jResponse := struct {
		Status string `json:"status"`
	}{Status: "error"}

	r.Body = http.MaxBytesReader(nil, r.Body, maxLookupBodyBytes)

	var payload struct {
		Id        string `json:"id"`
		BurnToken string `json:"burnToken"`
		Kind      string `json:"kind"`
	}
	dec := json.NewDecoder(r.Body)

	if dec.More() {
		if err := dec.Decode(&payload); err == nil && (payload.Kind == "message" || payload.Kind == "file") {
			if !isValidSecretID(payload.Id) {
				jResponse.Status = "no message"
			} else if !isValidHashedKey(payload.BurnToken) {
				jResponse.Status = "wrong key"
			} else {
				storeKey := getStoreKey(payload.Id)
				if payload.Kind == "file" {
					storeKey = getFileStoreKey(payload.Id)
				}
				status, burnErr := burnFunc(storeKey, payload.BurnToken)
				if burnErr == nil {
					jResponse.Status = status
					if status == "ok" {
						appStats.Record(burnCounter, payload.Kind)
					}
				} else if errors.Is(burnErr, errConsumeMessageContention) {
					responseCode = http.StatusServiceUnavailable
					jResponse.Status = "retry"
				} else {
					log.Println(burnErr)
				}
			}
		} else if err != nil {
			log.Println(err)
		}
	}

	response, _ = json.Marshal(jResponse)
	return
}

/*
*
Good to have this api for everyone

func apiGetRandomPass(r *http.Request) (responseCode int, response []byte) {

}
*/
func apiGetMessage(r *http.Request) (responseCode int, response []byte) {
	responseCode = 200

	jResponse := struct {
		Status         string `json:"status"`
		CryptedMessage string `json:"cryptedMessage"`
		ViewsLeft      int    `json:"viewsLeft"`
		ExpiresIn      int    `json:"expiresIn"`
	}{
		Status: "error",
		// NewId:strconv.FormatInt(32, 16)
		CryptedMessage: "0",
	}

	r.Body = http.MaxBytesReader(nil, r.Body, maxLookupBodyBytes)

	var payload struct {
		Id        string `json:"id"`
		HashedKey string `json:"hashedKey"`
	}
	dec := json.NewDecoder(r.Body)

	if dec.More() {
		err := dec.Decode(&payload)
		if err == nil {
			// Reject ids/keys that cannot be ours before building a Redis key.
			// A malformed id cannot name an existing secret ("no message"); a
			// malformed key can never match ("wrong key"). Both mirror what the
			// storage layer would answer, so no new response shape is introduced.
			if !isValidSecretID(payload.Id) && !isValidRequestID(payload.Id) {
				jResponse.Status = "no message"
			} else if !isValidHashedKey(payload.HashedKey) {
				jResponse.Status = "wrong key"
			} else {
				if DEBUG {
					log.Printf("payload <- storage: %v, %v\n", payload.Id, payload.HashedKey)
				}
				storedMessage, viewsLeft, expiresIn, status, err := consumeMessageFromStorageFunc(payload.Id, payload.HashedKey)
				if err == nil {
					switch status {
					case "ok":
						jResponse.Status = "ok"
						jResponse.CryptedMessage = storedMessage.Message
						jResponse.ViewsLeft = viewsLeft
						jResponse.ExpiresIn = expiresIn
						if isValidRequestID(payload.Id) {
							appStats.Record(requestCounter, "opened")
						}
					case "wrong key":
						jResponse.Status = "wrong key"
						log.Println("Hashes aren't equal")
					case "no message":
						jResponse.Status = "no message"
					}
				} else if errors.Is(err, errConsumeMessageContention) {
					responseCode = http.StatusServiceUnavailable
					jResponse.Status = "retry"
				} else {
					log.Println(err)
				}

			}
		}
	}
	response, _ = json.Marshal(jResponse)
	return
}

// apiSecretStatus reports, for a batch of ids, whether each secret still exists
// in storage. It is NON-CONSUMING: it never reads or deletes a secret, requires
// no hashedKey, and returns only existence. A secret that was consumed or
// expired is already gone from Redis, so it reports false.
func apiSecretStatus(r *http.Request) (responseCode int, response []byte) {
	responseCode = 200

	jResponse := struct {
		Status  string            `json:"status"`
		Secrets map[string]bool   `json:"secrets"`
		Pending any               `json:"pending,omitempty"`
		Notes   map[string]string `json:"notes,omitempty"`
	}{
		Status:  "error",
		Secrets: map[string]bool{},
	}

	r.Body = http.MaxBytesReader(nil, r.Body, maxStatusBodyBytes)

	var payload struct {
		Ids   []string `json:"ids"`
		Notes bool     `json:"notes"`
	}
	dec := json.NewDecoder(r.Body)

	if dec.More() {
		if err := dec.Decode(&payload); err == nil {
			// Keep only well-formed storage ids, capped at maxStatusIDs.
			ids := make([]string, 0, len(payload.Ids))
			for _, id := range payload.Ids {
				if !isValidSecretID(id) && !isValidRequestID(id) {
					continue
				}
				ids = append(ids, id)
				if len(ids) >= maxStatusIDs {
					break
				}
			}
			// Pending is read before the answers: an answer landing in between reads as answered, never as gone.
			var pending []string
			var err error
			queriedRequests := false
			if requestIDs := filterRequestIDs(ids); len(requestIDs) > 0 {
				queriedRequests = true
				pending, err = requestsPendingFunc(requestIDs)
			}
			var notes map[string]string
			if err == nil && payload.Notes && len(pending) > 0 {
				var notesErr error
				if notes, notesErr = requestNotesFunc(pending); notesErr != nil {
					log.Println(notesErr)
					notes = nil
				}
			}
			var statuses map[string]bool
			if err == nil {
				statuses, err = secretsExistFunc(ids)
			}
			if err == nil {
				jResponse.Status = "ok"
				jResponse.Secrets = statuses
				if queriedRequests {
					// Present (even empty) whenever request ids were asked about, so clients can tell it from an old backend.
					jResponse.Pending = append([]string{}, pending...)
				}
				jResponse.Notes = notes
			} else {
				log.Println(err)
			}
		} else {
			log.Println(err)
		}
	}

	response, _ = json.Marshal(jResponse)
	return
}

func isValidRequestNote(note string) bool {
	if note == "" {
		return true
	}
	iv, ciphertext, found := strings.Cut(note, ".")
	if !found || len(note) > maxRequestNoteLen || !isBase64URLOfLen(iv, noteIVLen) || len(ciphertext) < noteMinCiphertextLen {
		return false
	}
	return isBase64URLOfLen(ciphertext, len(ciphertext))
}

func filterRequestIDs(ids []string) []string {
	var requestIDs []string
	for _, id := range ids {
		if isValidRequestID(id) {
			requestIDs = append(requestIDs, id)
		}
	}
	return requestIDs
}

func parseFileLifetime(durationStr, viewsStr string) (duration int, views int) {
	duration = defaultDuration
	if d, err := strconv.Atoi(durationStr); err == nil && d > 0 && d <= maxDuration {
		duration = d
	}
	views = 1
	if parsedViews, err := strconv.Atoi(viewsStr); err == nil {
		views = min(max(parsedViews, 1), maxFileViews)
	}
	return duration, views
}

func parseChunkLifetime(durationStr, viewsStr string) (duration int, views int, ok bool) {
	duration, err := strconv.Atoi(durationStr)
	if err != nil || duration < 1 || duration > maxDuration {
		return 0, 0, false
	}
	views = 1
	if viewsStr != "" {
		if views, err = strconv.Atoi(viewsStr); err != nil || views < 1 || views > maxFileViews {
			return 0, 0, false
		}
	}
	return duration, views, true
}

func apiSaveSecretFile(r *http.Request) (responseCode int, response []byte) {
	if r.URL.Query().Has("u") {
		return apiSaveFileChunk(r)
	}

	responseCode = 200
	jResponse := struct {
		Status string `json:"status"`
		NewId  string `json:"newId"`
	}{Status: "error", NewId: "0"}

	r.Body = http.MaxBytesReader(nil, r.Body, maxFileUploadBodyBytes)

	if err := r.ParseMultipartForm(maxMultipartMemory); err != nil {
		if r.MultipartForm != nil {
			if removeErr := r.MultipartForm.RemoveAll(); removeErr != nil {
				log.Printf("RemoveAll error: %v", removeErr)
			}
		}
		log.Printf("ParseMultipartForm error: %v", err)
		response, _ = json.Marshal(jResponse)
		return
	}
	defer func() {
		if r.MultipartForm == nil {
			return
		}
		if err := r.MultipartForm.RemoveAll(); err != nil {
			log.Printf("RemoveAll error: %v", err)
		}
	}()

	hashedKey := r.FormValue("hashedKey")
	submittedHash := r.FormValue("readTokenHash")
	wireVersion, _ := strconv.Atoi(r.FormValue("v"))
	clientID := r.FormValue("id")
	durationStr := r.FormValue("duration")
	viewsStr := r.FormValue("views")

	file, fileHeader, err := r.FormFile("file")
	if err != nil {
		log.Printf("FormFile error: %v", err)
		response, _ = json.Marshal(jResponse)
		return
	}
	defer file.Close()

	schemeVersion, clientDay, idOK := resolveClientIDSave(clientID, wireVersion)
	readTokenHash, scheme, schemeOK := resolveSaveScheme(hashedKey, submittedHash, schemeVersion)
	burnTokenHash := r.FormValue("burnTokenHash")
	if !idOK || !schemeOK || !isValidOptionalHash(burnTokenHash) {
		response, _ = json.Marshal(jResponse)
		return
	}

	duration, views := parseFileLifetime(durationStr, viewsStr)
	if clientID != "" && !expiryDayMatches(clientDay, time.Now(), duration) {
		jResponse.Status = "clock"
		response, _ = json.Marshal(jResponse)
		return
	}

	if DEBUG {
		log.Printf("payload -> file storage: %v bytes, stored key: %v, scheme: %v, Duration: %v\n", fileHeader.Size, readTokenHash, scheme, duration)
	}

	// Ensure storage dir exists
	if err := os.MkdirAll(fileStorageDir, 0750); err != nil {
		log.Printf("MkdirAll error: %v", err)
		response, _ = json.Marshal(jResponse)
		return
	}
	ttl := time.Duration(duration) * time.Second

	if clientID != "" {
		record := StoredFile{
			Encrypted:     true,
			HashedKey:     readTokenHash,
			Version:       scheme,
			BurnTokenHash: burnTokenHash,
		}
		if views != 1 {
			record.Views = views
		}
		status, err := saveFileWithClientID(clientID, file, record, ttl, views)
		switch {
		case err == nil:
			jResponse.Status = status
			if status == "ok" {
				jResponse.NewId = clientID
			}
		case errors.Is(err, errConsumeMessageContention):
			responseCode = http.StatusServiceUnavailable
			jResponse.Status = "retry"
		default:
			log.Printf("saveFileWithClientID error: %v", err)
		}
		response, _ = json.Marshal(jResponse)
		return
	}

	for attempt := 0; attempt < maxStorageIDAttempts; attempt++ {
		now := time.Now().UTC()
		storeKey, err := generateStorageID()
		if err != nil {
			log.Printf("generateStorageID error: %v", err)
			response, _ = json.Marshal(jResponse)
			return
		}

		filePath := filepath.Join(fileStorageDir, storeKey+".enc")
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			log.Printf("Seek error: %v", err)
			response, _ = json.Marshal(jResponse)
			return
		}

		storedFile, err := os.OpenFile(filePath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			if os.IsExist(err) {
				continue
			}

			log.Printf("OpenFile error: %v", err)
			response, _ = json.Marshal(jResponse)
			return
		}

		if err := fillStoredFile(storedFile, filePath, file, now, ttl); err != nil {
			response, _ = json.Marshal(jResponse)
			return
		}

		record := StoredFile{
			Encrypted:     true,
			FileUri:       filePath,
			HashedKey:     readTokenHash,
			Version:       scheme,
			BurnTokenHash: burnTokenHash,
		}
		if views != 1 {
			record.Views = views
		}
		valueToStore, _ := json.Marshal(record)
		ok, err := setFileRecordFunc(storeKey, valueToStore, ttl)
		if err != nil {
			_ = os.Remove(filePath)
			log.Printf("SetNX error: %v", err)
			response, _ = json.Marshal(jResponse)
			return
		}
		if !ok {
			_ = os.Remove(filePath)
			continue
		}

		if err := incrementStoredFileCountersFunc(views, now); err != nil {
			log.Printf("incrementStoredFileCounters error: %v", err)
		}

		jResponse.Status = "ok"
		jResponse.NewId = storeKey
		response, _ = json.Marshal(jResponse)
		return
	}

	log.Printf("apiSaveSecretFile: failed to allocate unique storage id after %d attempts", maxStorageIDAttempts)
	response, _ = json.Marshal(jResponse)
	return
}

func fillStoredFile(storedFile *os.File, filePath string, file io.Reader, now time.Time, ttl time.Duration) error {
	if _, err := io.Copy(storedFile, file); err != nil {
		_ = storedFile.Close()
		_ = os.Remove(filePath)
		log.Printf("io.Copy error: %v", err)
		return err
	}

	if err := storedFile.Close(); err != nil {
		_ = os.Remove(filePath)
		log.Printf("Close error: %v", err)
		return err
	}

	if err := os.Chtimes(filePath, now, now.Add(ttl)); err != nil {
		_ = os.Remove(filePath)
		log.Printf("Chtimes error: %v", err)
		return err
	}
	return nil
}

func saveFileWithClientID(id string, file io.Reader, record StoredFile, ttl time.Duration, views int) (string, error) {
	now := time.Now().UTC()
	filePath := filepath.Join(fileStorageDir, id+".enc")
	storedFile, err := os.OpenFile(filePath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if os.IsExist(err) {
		return "exists", nil
	}
	if err != nil {
		return "error", err
	}
	if err := fillStoredFile(storedFile, filePath, file, now, ttl); err != nil {
		return "error", err
	}

	record.FileUri = filePath
	valueToStore, _ := json.Marshal(record)
	status, err := claimClientIDFunc(getRedisClient(), id, getFileStoreKey(id), valueToStore, ttl)
	if err != nil || status != "ok" {
		_ = os.Remove(filePath)
		return status, err
	}

	if err := incrementStoredFileCountersFunc(views, now); err != nil {
		log.Printf("incrementStoredFileCounters error: %v", err)
	}
	return status, nil
}

func apiSaveFileChunk(r *http.Request) (responseCode int, response []byte) {
	jResponse := struct {
		Status string `json:"status"`
		NewId  string `json:"newId,omitempty"`
	}{Status: "error"}
	responseCode = http.StatusBadRequest
	defer func() {
		response, _ = json.Marshal(jResponse)
	}()

	query := r.URL.Query()
	uploadID := query.Get("u")
	index, indexErr := strconv.Atoi(query.Get("i"))
	chunks, chunksErr := strconv.Atoi(query.Get("n"))
	if !isValidStorageID(uploadID) || indexErr != nil || chunksErr != nil ||
		chunks < 1 || chunks > maxFileChunks || index < 0 || index >= chunks {
		return
	}

	r.Body = http.MaxBytesReader(nil, r.Body, fileChunkBytes+fileUploadOverheadBytes)
	if err := r.ParseMultipartForm(fileChunkBytes + fileUploadOverheadBytes); err != nil {
		log.Printf("apiSaveFileChunk: ParseMultipartForm: %v", err)
		return
	}
	defer func() {
		if err := r.MultipartForm.RemoveAll(); err != nil {
			log.Printf("RemoveAll error: %v", err)
		}
	}()
	chunk, chunkHeader, err := r.FormFile("file")
	if err != nil {
		return
	}
	defer chunk.Close()

	wireVersion, _ := strconv.Atoi(r.FormValue("v"))
	clientID := r.FormValue("id")
	schemeVersion, clientDay, idOK := resolveClientIDSave(clientID, wireVersion)
	readTokenHash, scheme, schemeOK := resolveSaveScheme("", r.FormValue("readTokenHash"), schemeVersion)
	isLast := index == chunks-1
	duration, views, lifetimeOK := parseChunkLifetime(r.FormValue("duration"), r.FormValue("views"))
	burnTokenHash := r.FormValue("burnTokenHash")
	if !idOK || !schemeOK || !lifetimeOK || !isValidOptionalHash(burnTokenHash) || chunkHeader.Size <= 0 || chunkHeader.Size > fileChunkBytes ||
		(!isLast && chunkHeader.Size != fileChunkBytes) {
		return
	}
	want := FileUpload{Chunks: chunks, HashedKey: readTokenHash, BurnTokenHash: burnTokenHash, Version: scheme, Duration: duration, Views: views, ClientID: clientID}

	hash := sha256.New()
	_, err = io.Copy(hash, chunk)
	if err == nil {
		_, err = chunk.Seek(0, io.SeekStart)
	}
	if err != nil {
		log.Printf("apiSaveFileChunk: hash chunk %d: %v", index, err)
		responseCode = http.StatusInternalServerError
		return
	}
	sum := hex.EncodeToString(hash.Sum(nil))

	client := fileUploadRedisFunc()
	answerIfPublished := func(upload FileUploadRecord) bool {
		if upload.Published && upload.sameSettings(want) && upload.Hashes[strconv.Itoa(index)] == sum {
			responseCode = http.StatusOK
			jResponse.Status = "ok"
			jResponse.NewId = upload.StoreKey
		}
		return upload.Published
	}
	answeredFromPublication := func() bool {
		upload, _, err := loadFileUpload(client, uploadID)
		if err != nil {
			log.Printf("apiSaveFileChunk: publication check: %v", err)
			responseCode = http.StatusInternalServerError
			return true
		}
		return answerIfPublished(upload)
	}

	rejectClientID := func(status string) {
		responseCode = http.StatusOK
		jResponse.Status = status
	}

	upload, found, err := loadFileUpload(client, uploadID)
	if err == nil && !found {
		if clientID != "" && !expiryDayMatches(clientDay, chunkClockFunc(), duration) {
			rejectClientID("clock")
			return
		}
		upload, err = startFileUpload(client, uploadID, want)
	}
	if errors.Is(err, errClientIDTaken) {
		rejectClientID("exists")
		return
	}
	if err != nil {
		log.Printf("apiSaveFileChunk: start upload: %v", err)
		responseCode = http.StatusInternalServerError
		return
	}
	if answerIfPublished(upload) || !upload.sameSettings(want) {
		return
	}

	writable, err := claimFileUploadChunk(client, uploadID, index, sum)
	if err != nil {
		log.Printf("apiSaveFileChunk: claim chunk %d: %v", index, err)
		responseCode = http.StatusInternalServerError
		return
	}
	if !writable {
		log.Printf("apiSaveFileChunk: chunk %d/%d differs from the bytes already sent for it", index, chunks)
		return
	}
	if answeredFromPublication() {
		return
	}

	filePath := filepath.Join(fileStorageDir, upload.StoreKey+".enc")
	if err := writeFileChunk(filePath, index, isLast, chunk, chunkHeader.Size); err != nil {
		log.Printf("apiSaveFileChunk: chunk %d/%d: %v", index, chunks, err)
		responseCode = http.StatusInternalServerError
		return
	}
	if err := restoreFileExpiry(client, upload.StoreKey, filePath); err != nil {
		log.Printf("apiSaveFileChunk: restore expiry: %v", err)
		responseCode = http.StatusInternalServerError
		return
	}

	received, err := recordFileUploadChunk(client, uploadID, upload.StoreKey, index)
	if err != nil {
		log.Printf("apiSaveFileChunk: record chunk: %v", err)
		responseCode = http.StatusInternalServerError
		return
	}
	if received < int64(chunks) {
		if answeredFromPublication() {
			return
		}
		responseCode = http.StatusOK
		jResponse.Status = "ok"
		return
	}

	newID, err := finishFileUpload(client, uploadID, upload.FileUpload, filePath)
	if errors.Is(err, errFileUploadFinishing) || errors.Is(err, errConsumeMessageContention) {
		responseCode = http.StatusServiceUnavailable
		jResponse.Status = "retry"
		return
	}
	if errors.Is(err, errClientIDTaken) {
		rejectClientID("exists")
		return
	}
	if errors.Is(err, errClientIDClock) {
		rejectClientID("clock")
		return
	}
	if err != nil {
		log.Printf("apiSaveFileChunk: finish upload: %v", err)
		responseCode = http.StatusInternalServerError
		return
	}
	responseCode = http.StatusOK
	jResponse.Status = "ok"
	jResponse.NewId = newID
	return
}

var errClientIDTaken = errors.New("client id is taken")
var errClientIDClock = errors.New("client id marker disagrees with the clock")

const (
	clientIDStartAttempts = 25
	clientIDStartPoll     = 20 * time.Millisecond
)

func startFileUpload(client *redis.Client, uploadID string, want FileUpload) (FileUploadRecord, error) {
	if err := os.MkdirAll(fileStorageDir, 0750); err != nil {
		return FileUploadRecord{}, err
	}
	if want.ClientID != "" {
		return startClientIDFileUpload(client, uploadID, want)
	}

	for attempt := 0; attempt < maxStorageIDAttempts; attempt++ {
		storeKey, err := generateStorageID()
		if err != nil {
			return FileUploadRecord{}, err
		}
		filePath := filepath.Join(fileStorageDir, storeKey+".enc")
		reserved, err := os.OpenFile(filePath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if os.IsExist(err) {
			continue
		}
		if err != nil {
			return FileUploadRecord{}, err
		}
		_ = reserved.Close()
		now := time.Now().UTC()
		if err := os.Chtimes(filePath, now, now.Add(fileUploadTTL)); err != nil {
			_ = os.Remove(filePath)
			return FileUploadRecord{}, err
		}

		want.StoreKey = storeKey
		upload, err := claimFileUpload(client, uploadID, want)
		if err != nil || upload.StoreKey != storeKey {
			_ = os.Remove(filePath)
		}
		return upload, err
	}

	return FileUploadRecord{}, errStorageIDCollision
}

// A blob without an upload record may be a parallel first slice of this upload still claiming it, so wait for it.
func startClientIDFileUpload(client *redis.Client, uploadID string, want FileUpload) (FileUploadRecord, error) {
	taken, err := clientIDTaken(client, want.ClientID)
	if err != nil {
		return FileUploadRecord{}, err
	}
	if taken {
		return FileUploadRecord{}, errClientIDTaken
	}

	want.StoreKey = want.ClientID
	filePath := filepath.Join(fileStorageDir, want.StoreKey+".enc")
	for attempt := 0; attempt < clientIDStartAttempts; attempt++ {
		reserved, err := os.OpenFile(filePath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if os.IsExist(err) {
			upload, found, loadErr := loadFileUpload(client, uploadID)
			if loadErr != nil {
				return FileUploadRecord{}, loadErr
			}
			if found {
				return upload, nil
			}
			time.Sleep(clientIDStartPoll)
			continue
		}
		if err != nil {
			return FileUploadRecord{}, err
		}
		_ = reserved.Close()
		now := time.Now().UTC()
		if err := os.Chtimes(filePath, now, now.Add(fileUploadTTL)); err != nil {
			_ = os.Remove(filePath)
			return FileUploadRecord{}, err
		}

		upload, err := claimFileUpload(client, uploadID, want)
		if err != nil {
			_ = os.Remove(filePath)
		}
		return upload, err
	}
	return FileUploadRecord{}, errClientIDTaken
}

func writeFileChunk(filePath string, index int, isLast bool, chunk io.Reader, size int64) error {
	file, err := os.OpenFile(filePath, os.O_WRONLY, 0)
	if err != nil {
		return err
	}

	offset := int64(index) * fileChunkBytes
	written, err := io.Copy(io.NewOffsetWriter(file, offset), chunk)
	if err == nil && written != size {
		err = io.ErrShortWrite
	}
	if err == nil && isLast {
		err = file.Truncate(offset + written)
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}

	// The mtime is the janitor's deadline, and the write just moved it to now.
	now := time.Now().UTC()
	return os.Chtimes(filePath, now, now.Add(fileUploadTTL))
}

// A duplicate chunk racing completion must not shorten a live file's mtime (finishFileUpload sets the record first).
func restoreFileExpiry(client *redis.Client, storeKey, filePath string) error {
	ttl, err := client.PTTL(getFileStoreKey(storeKey)).Result()
	if err != nil || ttl <= 0 {
		return err
	}
	now := time.Now().UTC()
	if err := os.Chtimes(filePath, now, now.Add(ttl)); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

var errFileUploadFinishing = errors.New("another request is finishing this upload")

func finishFileUpload(client *redis.Client, uploadID string, upload FileUpload, filePath string) (string, error) {
	locked, err := lockFileUploadFinish(client, uploadID)
	if err != nil {
		return "", err
	}
	if !locked {
		return "", errFileUploadFinishing
	}
	defer func() {
		if err := unlockFileUploadFinish(client, uploadID); err != nil {
			log.Printf("unlockFileUploadFinish error: %v", err)
		}
	}()

	if current, _, err := loadFileUpload(client, uploadID); err != nil || current.Published {
		return current.StoreKey, err
	}
	hashes, err := loadFileUploadHashes(client, uploadID)
	if err == nil && len(hashes) != upload.Chunks {
		err = fmt.Errorf("upload has %d chunk hashes, want %d", len(hashes), upload.Chunks)
	}
	if err != nil {
		return "", err
	}

	record := StoredFile{
		Encrypted:     true,
		FileUri:       filePath,
		HashedKey:     upload.HashedKey,
		Version:       upload.Version,
		BurnTokenHash: upload.BurnTokenHash,
	}
	if upload.Views != 1 {
		record.Views = upload.Views
	}
	valueToStore, _ := json.Marshal(record)

	now := time.Now().UTC()
	ttl := time.Duration(upload.Duration) * time.Second
	created := false
	clockRefused := false
	if upload.ClientID != "" {
		day, _ := parseExpiryDay(upload.ClientID[:expiryCodeLen])
		clockRefused = !expiryDayMatches(day, chunkClockFunc(), upload.Duration)
	}
	// The record's lifetime starts here, so the marker must still match the clock unless this upload already claimed it.
	if clockRefused {
		err = adoptFileRecord(client, upload, filePath)
		if err == redis.Nil {
			dropClientIDUpload(client, uploadID, upload.StoreKey, filePath)
			err = errClientIDClock
		}
		if errors.Is(err, errStorageIDCollision) {
			err = errClientIDTaken
		}
	} else {
		created, err = storeFileRecord(client, upload, valueToStore, ttl)
		if err == nil && !created {
			// A completion that died after creating the record left it for us.
			err = adoptFileRecord(client, upload, filePath)
			if upload.ClientID != "" && err == redis.Nil {
				dropClientIDUpload(client, uploadID, upload.StoreKey, filePath)
				err = errClientIDTaken
			}
			if upload.ClientID != "" && errors.Is(err, errStorageIDCollision) {
				err = errClientIDTaken
			}
		}
	}
	if err != nil {
		return "", err
	}
	if created {
		err = os.Chtimes(filePath, now, now.Add(ttl))
	} else {
		err = restoreFileExpiry(client, upload.StoreKey, filePath)
	}
	if err != nil {
		if created {
			_ = client.Del(getFileStoreKey(upload.StoreKey)).Err()
		}
		return "", err
	}

	if err := publishFileUploadFunc(client, uploadID, FileUploadRecord{FileUpload: upload, Hashes: hashes}); err != nil {
		return "", err
	}
	if err := incrementStoredFileCountersFunc(upload.Views, now); err != nil {
		log.Printf("incrementStoredFileCounters error: %v", err)
	}
	return upload.StoreKey, nil
}

func dropClientIDUpload(client *redis.Client, uploadID, storeKey, filePath string) {
	_ = os.Remove(filePath)
	if err := client.Del(getFileUploadKey(uploadID), getFileUploadChunksKey(uploadID, storeKey), getFileUploadHashesKey(uploadID)).Err(); err != nil {
		log.Printf("dropClientIDUpload: %v", err)
	}
}

func storeFileRecord(client *redis.Client, upload FileUpload, value []byte, ttl time.Duration) (bool, error) {
	if upload.ClientID == "" {
		return setFileRecordFunc(upload.StoreKey, value, ttl)
	}
	status, err := claimClientIDFunc(client, upload.ClientID, getFileStoreKey(upload.ClientID), value, ttl)
	return status == "ok", err
}

func adoptFileRecord(client *redis.Client, upload FileUpload, filePath string) error {
	value, err := client.Get(getFileStoreKey(upload.StoreKey)).Result()
	if err != nil {
		return err
	}
	var existing StoredFile
	if err := json.Unmarshal([]byte(value), &existing); err != nil {
		return err
	}
	if existing.FileUri != filePath || (upload.ClientID != "" && existing.HashedKey != upload.HashedKey) {
		return errStorageIDCollision
	}
	return nil
}

// writeFileError answers with JSON rather than http.Error's text/plain: a
// download response is binary, so clients tell success from failure by
// Content-Type, and a text/plain error reads as neither.
func writeFileError(w http.ResponseWriter, code int) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_, _ = w.Write([]byte(`{"status":"error"}`))
}

// apiGetFile writes directly to ResponseWriter (binary stream)
func apiGetFile(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Access-Control-Expose-Headers", "X-1Time-Views-Left, X-1Time-Expires-In")

	var payload struct {
		Id        string `json:"id"`
		HashedKey string `json:"hashedKey"`
	}

	r.Body = http.MaxBytesReader(nil, r.Body, maxLookupBodyBytes)

	dec := json.NewDecoder(r.Body)
	if !dec.More() {
		writeFileError(w, http.StatusBadRequest)
		return
	}
	// Validate the fixed id/hashedKey shapes before they reach Redis key building.
	if err := dec.Decode(&payload); err != nil || !isValidSecretID(payload.Id) || !isValidHashedKey(payload.HashedKey) {
		writeFileError(w, http.StatusBadRequest)
		return
	}

	if DEBUG {
		log.Printf("payload <- file storage: %v, %v\n", payload.Id, payload.HashedKey)
	}

	reservation, status, err := reserveFileDownloadFunc(payload.Id, payload.HashedKey)
	if err != nil {
		if errors.Is(err, errConsumeMessageContention) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"status":"retry"}`))
			return
		}
		log.Printf("reserveFileDownload error: %v", err)
		writeFileError(w, http.StatusInternalServerError)
		return
	}

	switch status {
	case "wrong key":
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"wrong key"}`))
		return
	case "no message":
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"no message"}`))
		return
	}

	defer reservation.File.Close()

	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-1Time-Views-Left", strconv.Itoa(reservation.ViewsLeft))
	if reservation.ExpiresInSeconds > 0 {
		w.Header().Set("X-1Time-Expires-In", strconv.Itoa(reservation.ExpiresInSeconds))
	}
	if info, statErr := reservation.File.Stat(); statErr == nil {
		w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	} else {
		log.Printf("Stat file error: %v", statErr)
	}
	w.WriteHeader(http.StatusOK)
	_, err = io.Copy(w, reservation.File)
	if err != nil {
		log.Printf("Couldn't stream the whole file: %v", err)
	}
	if reservation.ViewsLeft == 0 {
		// Other successful reservations already hold open descriptors, so
		// unlinking the path after the final stream attempt does not interrupt
		// their reads on POSIX.
		if err := os.Remove(reservation.StoredFile.FileUri); err != nil && !os.IsNotExist(err) {
			log.Printf("Remove file error: %v", err)
		}
	}
}

func apiHandler(w http.ResponseWriter, r *http.Request) {
	responseCode := 400
	var response []byte
	w.Header().Set("Content-Type", "application/json")

	if DEBUG {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Headers", "	content-type, accept")
	}

	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		responseCode = http.StatusMethodNotAllowed
		jResponse := struct {
			Code        int    `json:"code"`
			Description string `json:"description"`
		}{responseCode, "Only POST is allowed for API endpoints"}
		response, _ = json.Marshal(jResponse)
		w.WriteHeader(responseCode)
		_, err := w.Write(response)
		if err != nil {
			log.Println(err)
		}
		return
	}

	apiCall := r.URL.Path[len("/api/"):]
	switch apiCall {
	case "saveSecret":
		responseCode, response = apiSaveSecret(r)
	case "get":
		responseCode, response = apiGetMessage(r)
	case "secretStatus":
		responseCode, response = apiSecretStatus(r)
	case "request":
		responseCode, response = apiRequestSecret(r)
	case "burn":
		responseCode, response = apiBurn(r)
	case "answer":
		responseCode, response = apiAnswerRequest(r)
	case "saveFile":
		responseCode, response = apiSaveSecretFile(r)
	case "getFile":
		apiGetFile(w, r)
		return
	case "stat":
		responseCode, response = apiStat(r)
	case "ss":
		responseCode, response = apiStatSnapshot()
	default:
		jResponse := struct {
			Code        int    `json:"code"`
			Description string `json:"description"`
		}{responseCode, "Not implemented yet"}
		response, _ = json.Marshal(jResponse)
	}
	w.WriteHeader(responseCode)
	if responseCode == http.StatusNoContent || len(response) == 0 {
		return
	}
	_, err := w.Write(response)
	if err != nil {
		log.Println(err)
	}

}
