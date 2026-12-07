package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-redis/redis"
)

// Lookup fixtures in the shapes the handlers now enforce: ids are 22-char
// base64url (see generateStorageID) and hashed keys are 64-char lowercase hex.
const (
	testStorageID = "msg123AAAAAAAAAAAAAAAA"
	testRequestID = "req1234AAAAAAAAAAAAAAAA"
	testHashedKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	testFileID    = "file123BBBBBBBBBBBBBBB"
	testFileHash  = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
)

func expiryFor(duration int) string {
	day := int((time.Now().UnixMilli()+int64(duration)*1000+86399999)/86400000) % expiryDays
	return string([]byte{expiryAlphabet[day/62], expiryAlphabet[day%62]})
}

func restoreHandlerHooks(t *testing.T) {
	t.Helper()

	originalSaveToStorage := saveToStorageFunc
	originalConsumeMessage := consumeMessageFromStorageFunc
	originalReserveFileDownload := reserveFileDownloadFunc
	originalSetFileRecord := setFileRecordFunc
	originalIncrementStoredFileCounters := incrementStoredFileCountersFunc
	originalSecretsExist := secretsExistFunc
	originalRequestsPending := requestsPendingFunc
	originalRequestNotes := requestNotesFunc
	originalIncrementStoredSecretCounters := incrementStoredSecretCountersFunc
	originalPublishFileUpload := publishFileUploadFunc
	originalBurn := burnFunc
	originalClaimClientID := claimClientIDFunc
	originalChunkClock := chunkClockFunc

	// Stats are a side effect of saving; stub them out so tests do not need Redis.
	incrementStoredSecretCountersFunc = func(views int, now time.Time) error { return nil }
	incrementStoredFileCountersFunc = func(views int, now time.Time) error { return nil }
	requestsPendingFunc = func([]string) ([]string, error) { return nil, nil }

	t.Cleanup(func() {
		saveToStorageFunc = originalSaveToStorage
		consumeMessageFromStorageFunc = originalConsumeMessage
		reserveFileDownloadFunc = originalReserveFileDownload
		setFileRecordFunc = originalSetFileRecord
		incrementStoredFileCountersFunc = originalIncrementStoredFileCounters
		secretsExistFunc = originalSecretsExist
		requestsPendingFunc = originalRequestsPending
		requestNotesFunc = originalRequestNotes
		incrementStoredSecretCountersFunc = originalIncrementStoredSecretCounters
		publishFileUploadFunc = originalPublishFileUpload
		burnFunc = originalBurn
		claimClientIDFunc = originalClaimClientID
		chunkClockFunc = originalChunkClock
	})
}

func TestAPIHandlerRequiresPOST(t *testing.T) {
	tests := []string{
		"/api/saveSecret",
		"/api/get",
		"/api/unknown",
	}

	for _, path := range tests {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		rec := httptest.NewRecorder()

		apiHandler(rec, req)

		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("%s: got status %d, want %d", path, rec.Code, http.StatusMethodNotAllowed)
		}
		if got := rec.Header().Get("Allow"); got != http.MethodPost {
			t.Fatalf("%s: got Allow header %q, want %q", path, got, http.MethodPost)
		}
	}
}

func TestAPIHandlerUnknownPostReturnsNotImplemented(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "/api/unknown", strings.NewReader(`{}`))
	rec := httptest.NewRecorder()

	apiHandler(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("got status %d, want %d", rec.Code, http.StatusBadRequest)
	}
	if !strings.Contains(rec.Body.String(), "Not implemented yet") {
		t.Fatalf("body = %s, want not implemented response", rec.Body.String())
	}
}

func TestAPISaveSecretStoresEncryptedPayload(t *testing.T) {
	restoreHandlerHooks(t)

	var stored StoredMessage
	var ttl time.Duration
	saveToStorageFunc = func(value interface{}, duration time.Duration, views int) (string, error) {
		ttl = duration
		raw, ok := value.([]byte)
		if !ok {
			t.Fatalf("stored value type = %T, want []byte", value)
		}
		if err := json.Unmarshal(raw, &stored); err != nil {
			t.Fatalf("stored payload is not StoredMessage JSON: %v", err)
		}
		return "msg123", nil
	}

	req := httptest.NewRequest(http.MethodPost, "/api/saveSecret", strings.NewReader(`{"secretMessage":"ciphertext","hashedKey":"`+testHashedKey+`","duration":60}`))
	responseCode, response := apiSaveSecret(req)

	if responseCode != http.StatusOK {
		t.Fatalf("apiSaveSecret() code = %d, want %d", responseCode, http.StatusOK)
	}
	if !strings.Contains(string(response), `"status":"ok"`) || !strings.Contains(string(response), `"newId":"msg123"`) {
		t.Fatalf("response = %s, want ok with new id", response)
	}
	if !stored.Encrypted || stored.Message != "ciphertext" || stored.HashedKey != testHashedKey {
		t.Fatalf("stored payload = %#v, want encrypted ciphertext with hash", stored)
	}
	if ttl != 60*time.Second {
		t.Fatalf("ttl = %s, want 60s", ttl)
	}
}

func TestAPISaveSecretStoresClampedViews(t *testing.T) {
	tests := []struct {
		name      string
		payload   string
		wantViews int
	}{
		{name: "absent views stays legacy shape", payload: `{"secretMessage":"c","hashedKey":"` + testHashedKey + `","duration":60}`, wantViews: 0},
		{name: "explicit single view stays legacy shape", payload: `{"secretMessage":"c","hashedKey":"` + testHashedKey + `","duration":60,"views":1}`, wantViews: 0},
		{name: "multi view stored as-is", payload: `{"secretMessage":"c","hashedKey":"` + testHashedKey + `","duration":60,"views":5}`, wantViews: 5},
		{name: "maximum views stored as-is", payload: `{"secretMessage":"c","hashedKey":"` + testHashedKey + `","duration":60,"views":10}`, wantViews: maxViews},
		{name: "former unlimited sentinel collapses to single view", payload: `{"secretMessage":"c","hashedKey":"` + testHashedKey + `","duration":60,"views":-1}`, wantViews: 0},
		{name: "oversized clamped to max", payload: `{"secretMessage":"c","hashedKey":"` + testHashedKey + `","duration":60,"views":5000}`, wantViews: maxViews},
		{name: "garbage negative collapses to single view", payload: `{"secretMessage":"c","hashedKey":"` + testHashedKey + `","duration":60,"views":-7}`, wantViews: 0},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			restoreHandlerHooks(t)

			var stored StoredMessage
			saveToStorageFunc = func(value interface{}, duration time.Duration, views int) (string, error) {
				if err := json.Unmarshal(value.([]byte), &stored); err != nil {
					t.Fatalf("stored payload is not StoredMessage JSON: %v", err)
				}
				return "msg123", nil
			}

			req := httptest.NewRequest(http.MethodPost, "/api/saveSecret", strings.NewReader(tt.payload))
			if _, response := apiSaveSecret(req); !strings.Contains(string(response), `"status":"ok"`) {
				t.Fatalf("response = %s, want ok", response)
			}
			if stored.Views != tt.wantViews {
				t.Fatalf("stored.Views = %d, want %d", stored.Views, tt.wantViews)
			}
		})
	}
}

// The handler's stats responsibility is to hand the clamped view count to the
// storage layer, which records it together with the stored-secret counters.
func TestAPISaveSecretPassesClampedViewsToStorage(t *testing.T) {
	tests := []struct {
		name      string
		payload   string
		wantViews int
	}{
		{name: "absent views passes single view", payload: `{"secretMessage":"c","hashedKey":"` + testHashedKey + `","duration":60}`, wantViews: 1},
		{name: "multi view passed as-is", payload: `{"secretMessage":"c","hashedKey":"` + testHashedKey + `","duration":60,"views":5}`, wantViews: 5},
		{name: "maximum views passed as-is", payload: `{"secretMessage":"c","hashedKey":"` + testHashedKey + `","duration":60,"views":10}`, wantViews: maxViews},
		{name: "previous maximum clamped", payload: `{"secretMessage":"c","hashedKey":"` + testHashedKey + `","duration":60,"views":100}`, wantViews: maxViews},
		{name: "passed after clamping", payload: `{"secretMessage":"c","hashedKey":"` + testHashedKey + `","duration":60,"views":5000}`, wantViews: maxViews},
		{name: "negative collapses to single view", payload: `{"secretMessage":"c","hashedKey":"` + testHashedKey + `","duration":60,"views":-1}`, wantViews: 1},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			restoreHandlerHooks(t)

			gotViews := 0
			calls := 0
			saveToStorageFunc = func(value interface{}, duration time.Duration, views int) (string, error) {
				calls++
				gotViews = views
				return "msg123", nil
			}

			req := httptest.NewRequest(http.MethodPost, "/api/saveSecret", strings.NewReader(tt.payload))
			if _, response := apiSaveSecret(req); !strings.Contains(string(response), `"status":"ok"`) {
				t.Fatalf("response = %s, want ok", response)
			}
			if calls != 1 {
				t.Fatalf("saveToStorage calls = %d, want 1", calls)
			}
			if gotViews != tt.wantViews {
				t.Fatalf("views passed to storage = %d, want %d", gotViews, tt.wantViews)
			}
		})
	}
}

func TestAPISaveSecretRejectsMissingFields(t *testing.T) {
	restoreHandlerHooks(t)

	called := false
	saveToStorageFunc = func(value interface{}, duration time.Duration, views int) (string, error) {
		called = true
		return "unexpected", nil
	}

	req := httptest.NewRequest(http.MethodPost, "/api/saveSecret", strings.NewReader(`{"secretMessage":"","hashedKey":"`+testHashedKey+`","duration":60}`))
	_, response := apiSaveSecret(req)

	if called {
		t.Fatal("saveToStorageFunc should not be called for missing secretMessage")
	}
	if !strings.Contains(string(response), `"status":"error"`) {
		t.Fatalf("response = %s, want error", response)
	}
}

func TestAPISaveSecretRejectsOversizedBody(t *testing.T) {
	restoreHandlerHooks(t)

	called := false
	saveToStorageFunc = func(value interface{}, duration time.Duration, views int) (string, error) {
		called = true
		return "unexpected", nil
	}

	// A secretMessage larger than the body cap should be rejected before storage.
	oversized := strings.Repeat("A", maxSaveSecretBodyBytes+1)
	body := `{"secretMessage":"` + oversized + `","hashedKey":"` + testHashedKey + `","duration":60}`
	req := httptest.NewRequest(http.MethodPost, "/api/saveSecret", strings.NewReader(body))
	_, response := apiSaveSecret(req)

	if called {
		t.Fatal("saveToStorageFunc should not be called for an oversized body")
	}
	if !strings.Contains(string(response), `"status":"error"`) {
		t.Fatalf("response = %s, want error", response)
	}
}

func TestAPIGetMessageStatuses(t *testing.T) {
	tests := []struct {
		name       string
		status     string
		message    string
		viewsLeft  int
		expiresIn  int
		wantStatus string
		wantBody   string
	}{
		{name: "ok", status: "ok", message: "ciphertext", wantStatus: `"status":"ok"`, wantBody: `"cryptedMessage":"ciphertext"`},
		{name: "ok multi-view", status: "ok", message: "ciphertext", viewsLeft: 4, expiresIn: 259200, wantStatus: `"status":"ok"`, wantBody: `"expiresIn":259200`},
		{name: "wrong key", status: "wrong key", wantStatus: `"status":"wrong key"`},
		{name: "no message", status: "no message", wantStatus: `"status":"no message"`},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			restoreHandlerHooks(t)
			consumeMessageFromStorageFunc = func(key string, hashedKey string) (StoredMessage, int, int, string, error) {
				if key != testStorageID || hashedKey != testHashedKey {
					t.Fatalf("consume args = %q, %q; want %q, %q", key, hashedKey, testStorageID, testHashedKey)
				}
				return StoredMessage{Message: tt.message, HashedKey: testHashedKey, Encrypted: true}, tt.viewsLeft, tt.expiresIn, tt.status, nil
			}

			req := httptest.NewRequest(http.MethodPost, "/api/get", strings.NewReader(`{"id":"`+testStorageID+`","hashedKey":"`+testHashedKey+`"}`))
			responseCode, response := apiGetMessage(req)

			if responseCode != http.StatusOK {
				t.Fatalf("apiGetMessage() code = %d, want %d", responseCode, http.StatusOK)
			}
			if !strings.Contains(string(response), tt.wantStatus) {
				t.Fatalf("response = %s, missing %s", response, tt.wantStatus)
			}
			if tt.wantBody != "" && !strings.Contains(string(response), tt.wantBody) {
				t.Fatalf("response = %s, missing %s", response, tt.wantBody)
			}
		})
	}
}

func TestAPIGetMessageRejectsMalformedLookups(t *testing.T) {
	tests := []struct {
		name       string
		body       string
		wantStatus string
	}{
		{name: "empty id", body: `{"id":"","hashedKey":"` + testHashedKey + `"}`, wantStatus: `"status":"no message"`},
		{name: "short id", body: `{"id":"abc","hashedKey":"` + testHashedKey + `"}`, wantStatus: `"status":"no message"`},
		{name: "id with redis wildcard", body: `{"id":"msg123AAAAAAAAAAAAAA*","hashedKey":"` + testHashedKey + `"}`, wantStatus: `"status":"no message"`},
		{name: "empty hashed key", body: `{"id":"` + testStorageID + `","hashedKey":""}`, wantStatus: `"status":"wrong key"`},
		{name: "non hex hashed key", body: `{"id":"` + testStorageID + `","hashedKey":"` + strings.Repeat("z", 64) + `"}`, wantStatus: `"status":"wrong key"`},
		{name: "oversized body", body: `{"id":"` + strings.Repeat("A", maxLookupBodyBytes+1) + `","hashedKey":"h"}`, wantStatus: `"status":"error"`},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			restoreHandlerHooks(t)
			called := false
			consumeMessageFromStorageFunc = func(key string, hashedKey string) (StoredMessage, int, int, string, error) {
				called = true
				return StoredMessage{}, 0, 0, "ok", nil
			}

			req := httptest.NewRequest(http.MethodPost, "/api/get", strings.NewReader(tt.body))
			responseCode, response := apiGetMessage(req)

			if called {
				t.Fatal("malformed lookup reached storage")
			}
			if responseCode != http.StatusOK {
				t.Fatalf("code = %d, want %d", responseCode, http.StatusOK)
			}
			if !strings.Contains(string(response), tt.wantStatus) {
				t.Fatalf("response = %s, want %s", response, tt.wantStatus)
			}
		})
	}
}

func TestAPIGetFileRejectsMalformedLookups(t *testing.T) {
	for _, tt := range []struct {
		name string
		body string
	}{
		{name: "short id", body: `{"id":"abc","hashedKey":"` + testFileHash + `"}`},
		{name: "non hex hashed key", body: `{"id":"` + testFileID + `","hashedKey":"nope"}`},
		{name: "oversized body", body: `{"id":"` + strings.Repeat("A", maxLookupBodyBytes+1) + `","hashedKey":"h"}`},
	} {
		t.Run(tt.name, func(t *testing.T) {
			restoreHandlerHooks(t)
			called := false
			reserveFileDownloadFunc = func(key string, hashedKey string) (FileDownloadReservation, string, error) {
				called = true
				return FileDownloadReservation{}, "ok", nil
			}

			req := httptest.NewRequest(http.MethodPost, "/api/getFile", strings.NewReader(tt.body))
			rec := httptest.NewRecorder()
			apiGetFile(rec, req)

			if called {
				t.Fatal("malformed lookup reached storage")
			}
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("code = %d, want %d", rec.Code, http.StatusBadRequest)
			}
		})
	}
}

func TestAPIGetMessageReturnsRetryableContention(t *testing.T) {
	restoreHandlerHooks(t)
	consumeMessageFromStorageFunc = func(key string, hashedKey string) (StoredMessage, int, int, string, error) {
		return StoredMessage{}, 0, 0, "retry", errConsumeMessageContention
	}

	req := httptest.NewRequest(http.MethodPost, "/api/get", strings.NewReader(`{"id":"`+testStorageID+`","hashedKey":"`+testHashedKey+`"}`))
	responseCode, response := apiGetMessage(req)

	if responseCode != http.StatusServiceUnavailable {
		t.Fatalf("apiGetMessage() code = %d, want %d", responseCode, http.StatusServiceUnavailable)
	}
	if !strings.Contains(string(response), `"status":"retry"`) {
		t.Fatalf("response = %s, want retry status", response)
	}
}

func TestAPISecretStatusReturnsExistenceMap(t *testing.T) {
	restoreHandlerHooks(t)

	idA, _ := generateStorageID()
	idB, _ := generateStorageID()

	var gotIDs []string
	secretsExistFunc = func(ids []string) (map[string]bool, error) {
		gotIDs = ids
		return map[string]bool{idA: true, idB: false}, nil
	}

	body, _ := json.Marshal(struct {
		Ids []string `json:"ids"`
	}{Ids: []string{idA, idB}})

	req := httptest.NewRequest(http.MethodPost, "/api/secretStatus", bytes.NewReader(body))
	responseCode, response := apiSecretStatus(req)

	if responseCode != http.StatusOK {
		t.Fatalf("apiSecretStatus() code = %d, want %d", responseCode, http.StatusOK)
	}
	if len(gotIDs) != 2 || gotIDs[0] != idA || gotIDs[1] != idB {
		t.Fatalf("secretsExist got ids %v, want [%s %s]", gotIDs, idA, idB)
	}

	var parsed struct {
		Status  string          `json:"status"`
		Secrets map[string]bool `json:"secrets"`
	}
	if err := json.Unmarshal(response, &parsed); err != nil {
		t.Fatalf("response is not JSON: %v (%s)", err, response)
	}
	if parsed.Status != "ok" {
		t.Fatalf("status = %q, want ok", parsed.Status)
	}
	if parsed.Secrets[idA] != true || parsed.Secrets[idB] != false {
		t.Fatalf("secrets = %v, want %s:true %s:false", parsed.Secrets, idA, idB)
	}
}

func TestAPISecretStatusCapsIDs(t *testing.T) {
	restoreHandlerHooks(t)

	var gotLen int
	secretsExistFunc = func(ids []string) (map[string]bool, error) {
		gotLen = len(ids)
		return map[string]bool{}, nil
	}

	ids := make([]string, maxStatusIDs+50)
	for i := range ids {
		id, err := generateStorageID()
		if err != nil {
			t.Fatalf("generateStorageID error: %v", err)
		}
		ids[i] = id
	}
	body, _ := json.Marshal(struct {
		Ids []string `json:"ids"`
	}{Ids: ids})

	req := httptest.NewRequest(http.MethodPost, "/api/secretStatus", bytes.NewReader(body))
	if _, response := apiSecretStatus(req); !strings.Contains(string(response), `"status":"ok"`) {
		t.Fatalf("response = %s, want ok", response)
	}
	if gotLen != maxStatusIDs {
		t.Fatalf("secretsExist got %d ids, want capped at %d", gotLen, maxStatusIDs)
	}
}

func TestAPISecretStatusFiltersInvalidIDs(t *testing.T) {
	restoreHandlerHooks(t)

	var got []string
	secretsExistFunc = func(ids []string) (map[string]bool, error) {
		got = ids
		return map[string]bool{}, nil
	}

	valid, err := generateStorageID()
	if err != nil {
		t.Fatalf("generateStorageID error: %v", err)
	}
	body, _ := json.Marshal(struct {
		Ids []string `json:"ids"`
	}{Ids: []string{valid, "tooshort", "bad*chars/not+base64url", "", valid + "extra"}})

	req := httptest.NewRequest(http.MethodPost, "/api/secretStatus", bytes.NewReader(body))
	if _, response := apiSecretStatus(req); !strings.Contains(string(response), `"status":"ok"`) {
		t.Fatalf("response = %s, want ok", response)
	}
	if len(got) != 1 || got[0] != valid {
		t.Fatalf("secretsExist got %v, want only the valid id %q", got, valid)
	}
}

func TestAPISecretStatusRejectsOversizedBody(t *testing.T) {
	restoreHandlerHooks(t)

	called := false
	secretsExistFunc = func(ids []string) (map[string]bool, error) {
		called = true
		return map[string]bool{}, nil
	}

	huge := strings.Repeat("a", maxStatusBodyBytes+100)
	req := httptest.NewRequest(http.MethodPost, "/api/secretStatus", strings.NewReader(`{"ids":["`+huge+`"]}`))
	_, response := apiSecretStatus(req)

	if called {
		t.Fatal("secretsExist must not be called when the body exceeds maxStatusBodyBytes")
	}
	if !strings.Contains(string(response), `"status":"error"`) {
		t.Fatalf("response = %s, want error", response)
	}
}

func TestIsValidStorageID(t *testing.T) {
	valid, err := generateStorageID()
	if err != nil {
		t.Fatalf("generateStorageID error: %v", err)
	}
	if !isValidStorageID(valid) {
		t.Fatalf("generated id %q should be valid", valid)
	}

	for _, bad := range []string{
		"",
		"short",
		valid + "x",                // too long
		valid[:len(valid)-1],       // too short
		"has space" + valid[9:],    // right length, illegal char (space)
		valid[:len(valid)-1] + "+", // right length, illegal base64url char (+)
	} {
		if isValidStorageID(bad) {
			t.Fatalf("id %q should be invalid", bad)
		}
	}
}

func TestAPISecretStatusReportsBackendError(t *testing.T) {
	restoreHandlerHooks(t)

	secretsExistFunc = func(ids []string) (map[string]bool, error) {
		return nil, errStorageIDCollision
	}

	req := httptest.NewRequest(http.MethodPost, "/api/secretStatus", strings.NewReader(`{"ids":["a"]}`))
	responseCode, response := apiSecretStatus(req)

	if responseCode != http.StatusOK {
		t.Fatalf("code = %d, want %d", responseCode, http.StatusOK)
	}
	if !strings.Contains(string(response), `"status":"error"`) {
		t.Fatalf("response = %s, want error status", response)
	}
}

func TestAPISaveSecretFileCleansMultipartTempFiles(t *testing.T) {
	tempDir := t.TempDir()
	t.Setenv("TMPDIR", tempDir)

	var body bytes.Buffer
	writer := multipart.NewWriter(&body)

	fileWriter, err := writer.CreateFormFile("file", "oversized.bin")
	if err != nil {
		t.Fatalf("CreateFormFile error: %v", err)
	}

	chunk := bytes.Repeat([]byte("a"), 1024*1024)
	// Must exceed the wire limit, not the advertised plaintext limit — the body cap
	// is what MaxBytesReader actually enforces, and this test exists to prove the
	// multipart temp files are removed when that cap trips mid-parse.
	remaining := maxFileUploadBodyBytes + 1
	for remaining > 0 {
		nextChunk := len(chunk)
		if remaining < nextChunk {
			nextChunk = remaining
		}
		if _, err := fileWriter.Write(chunk[:nextChunk]); err != nil {
			t.Fatalf("Write file chunk error: %v", err)
		}
		remaining -= nextChunk
	}

	if err := writer.WriteField("duration", "86400"); err != nil {
		t.Fatalf("WriteField error: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("Close writer error: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/api/saveFile", bytes.NewReader(body.Bytes()))
	req.Header.Set("Content-Type", writer.FormDataContentType())

	responseCode, _ := apiSaveSecretFile(req)
	if responseCode != http.StatusOK {
		t.Fatalf("apiSaveSecretFile() code = %d, want %d", responseCode, http.StatusOK)
	}

	entries, err := os.ReadDir(tempDir)
	if err != nil {
		t.Fatalf("ReadDir error: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("temporary multipart files were not cleaned up: %v", entries)
	}
}

func TestAPISaveSecretFileStoresBlobAndRecord(t *testing.T) {
	restoreHandlerHooks(t)

	originalDir := fileStorageDir
	fileStorageDir = t.TempDir()
	t.Cleanup(func() {
		fileStorageDir = originalDir
	})

	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	fileWriter, err := writer.CreateFormFile("file", "secret.enc")
	if err != nil {
		t.Fatalf("CreateFormFile error: %v", err)
	}
	if _, err := fileWriter.Write([]byte("encrypted file bytes")); err != nil {
		t.Fatalf("Write error: %v", err)
	}
	if err := writer.WriteField("hashedKey", testHashedKey); err != nil {
		t.Fatalf("WriteField hashedKey error: %v", err)
	}
	if err := writer.WriteField("duration", "120"); err != nil {
		t.Fatalf("WriteField duration error: %v", err)
	}
	if err := writer.WriteField("views", "5"); err != nil {
		t.Fatalf("WriteField views error: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("Close writer error: %v", err)
	}

	var record StoredFile
	var ttl time.Duration
	setFileRecordFunc = func(storeKey string, value interface{}, duration time.Duration) (bool, error) {
		ttl = duration
		raw, ok := value.([]byte)
		if !ok {
			t.Fatalf("file record value type = %T, want []byte", value)
		}
		if err := json.Unmarshal(raw, &record); err != nil {
			t.Fatalf("file record JSON error: %v", err)
		}
		if filepath.Base(record.FileUri) != storeKey+".enc" {
			t.Fatalf("record file path = %q, want basename %s.enc", record.FileUri, storeKey)
		}
		return true, nil
	}
	countedViews := 0
	incrementStoredFileCountersFunc = func(views int, now time.Time) error {
		countedViews = views
		return nil
	}

	req := httptest.NewRequest(http.MethodPost, "/api/saveFile", bytes.NewReader(body.Bytes()))
	req.Header.Set("Content-Type", writer.FormDataContentType())
	responseCode, response := apiSaveSecretFile(req)

	if responseCode != http.StatusOK {
		t.Fatalf("apiSaveSecretFile() code = %d, want %d", responseCode, http.StatusOK)
	}
	if !strings.Contains(string(response), `"status":"ok"`) {
		t.Fatalf("response = %s, want ok", response)
	}
	if !record.Encrypted || record.HashedKey != testHashedKey {
		t.Fatalf("record = %#v, want encrypted record with the legacy key", record)
	}
	if record.Views != 5 || countedViews != 5 {
		t.Fatalf("stored views = %d, counted views = %d, want 5", record.Views, countedViews)
	}
	if ttl != 120*time.Second {
		t.Fatalf("ttl = %s, want 120s", ttl)
	}
	content, err := os.ReadFile(record.FileUri)
	if err != nil {
		t.Fatalf("ReadFile stored blob error: %v", err)
	}
	if string(content) != "encrypted file bytes" {
		t.Fatalf("stored blob = %q, want encrypted file bytes", content)
	}
}

func TestAPISaveSecretFileRejectsMissingHashedKey(t *testing.T) {
	restoreHandlerHooks(t)

	originalDir := fileStorageDir
	fileStorageDir = t.TempDir()
	t.Cleanup(func() {
		fileStorageDir = originalDir
	})

	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	fileWriter, err := writer.CreateFormFile("file", "secret.enc")
	if err != nil {
		t.Fatalf("CreateFormFile error: %v", err)
	}
	if _, err := fileWriter.Write([]byte("encrypted file bytes")); err != nil {
		t.Fatalf("Write error: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("Close writer error: %v", err)
	}

	called := false
	setFileRecordFunc = func(storeKey string, value interface{}, duration time.Duration) (bool, error) {
		called = true
		return true, nil
	}

	req := httptest.NewRequest(http.MethodPost, "/api/saveFile", bytes.NewReader(body.Bytes()))
	req.Header.Set("Content-Type", writer.FormDataContentType())
	_, response := apiSaveSecretFile(req)

	if called {
		t.Fatal("setFileRecordFunc should not be called without hashedKey")
	}
	if !strings.Contains(string(response), `"status":"error"`) {
		t.Fatalf("response = %s, want error", response)
	}
}

func TestAPIGetFileStreamsAndDeletesFile(t *testing.T) {
	restoreHandlerHooks(t)

	tempDir := t.TempDir()
	filePath := filepath.Join(tempDir, "file.enc")
	if err := os.WriteFile(filePath, []byte("encrypted file bytes"), 0o600); err != nil {
		t.Fatalf("WriteFile error: %v", err)
	}
	reserveFileDownloadFunc = func(key string, hashedKey string) (FileDownloadReservation, string, error) {
		if key != testFileID || hashedKey != testFileHash {
			t.Fatalf("consume args = %q, %q; want %q, %q", key, hashedKey, testFileID, testFileHash)
		}
		file, err := os.Open(filePath)
		if err != nil {
			t.Fatalf("Open reservation file: %v", err)
		}
		return FileDownloadReservation{
			StoredFile: StoredFile{Encrypted: true, FileUri: filePath, HashedKey: testFileHash},
			File:       file,
		}, "ok", nil
	}

	req := httptest.NewRequest(http.MethodPost, "/api/getFile", strings.NewReader(`{"id":"`+testFileID+`","hashedKey":"`+testFileHash+`"}`))
	rec := httptest.NewRecorder()
	apiGetFile(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("apiGetFile() code = %d, want %d", rec.Code, http.StatusOK)
	}
	if rec.Header().Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("Content-Type = %q, want application/octet-stream", rec.Header().Get("Content-Type"))
	}
	if rec.Header().Get("X-1Time-Views-Left") != "0" {
		t.Fatalf("views-left header = %q, want 0", rec.Header().Get("X-1Time-Views-Left"))
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", rec.Header().Get("Cache-Control"))
	}
	if rec.Body.String() != "encrypted file bytes" {
		t.Fatalf("body = %q, want encrypted file bytes", rec.Body.String())
	}
	if _, err := os.Stat(filePath); !os.IsNotExist(err) {
		t.Fatalf("file should be deleted after stream, stat err=%v", err)
	}
}

func TestAPIGetFileKeepsBlobWhileDownloadsRemain(t *testing.T) {
	restoreHandlerHooks(t)

	filePath := filepath.Join(t.TempDir(), "file.enc")
	if err := os.WriteFile(filePath, []byte("encrypted file bytes"), 0o600); err != nil {
		t.Fatalf("WriteFile error: %v", err)
	}
	reserveFileDownloadFunc = func(key string, hashedKey string) (FileDownloadReservation, string, error) {
		file, err := os.Open(filePath)
		if err != nil {
			t.Fatalf("Open reservation file: %v", err)
		}
		return FileDownloadReservation{
			StoredFile:       StoredFile{Encrypted: true, FileUri: filePath, HashedKey: testFileHash, Views: 3},
			File:             file,
			ViewsLeft:        2,
			ExpiresInSeconds: 3600,
		}, "ok", nil
	}

	req := httptest.NewRequest(http.MethodPost, "/api/getFile", strings.NewReader(`{"id":"`+testFileID+`","hashedKey":"`+testFileHash+`"}`))
	rec := httptest.NewRecorder()
	apiGetFile(rec, req)

	if rec.Code != http.StatusOK || rec.Body.String() != "encrypted file bytes" {
		t.Fatalf("response = (%d, %q), want successful file", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("X-1Time-Views-Left") != "2" {
		t.Fatalf("views-left header = %q, want 2", rec.Header().Get("X-1Time-Views-Left"))
	}
	if rec.Header().Get("X-1Time-Expires-In") != "3600" {
		t.Fatalf("expires-in header = %q, want 3600", rec.Header().Get("X-1Time-Expires-In"))
	}
	if _, err := os.Stat(filePath); err != nil {
		t.Fatalf("file should remain while downloads remain: %v", err)
	}
}

func TestAPIGetFileReturnsRetryableContention(t *testing.T) {
	restoreHandlerHooks(t)
	reserveFileDownloadFunc = func(key string, hashedKey string) (FileDownloadReservation, string, error) {
		return FileDownloadReservation{}, "retry", errConsumeMessageContention
	}

	req := httptest.NewRequest(http.MethodPost, "/api/getFile", strings.NewReader(`{"id":"`+testFileID+`","hashedKey":"`+testFileHash+`"}`))
	rec := httptest.NewRecorder()
	apiGetFile(rec, req)

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("code = %d, want %d", rec.Code, http.StatusServiceUnavailable)
	}
	if !strings.Contains(rec.Body.String(), `"status":"retry"`) {
		t.Fatalf("body = %s, want retry status", rec.Body.String())
	}
}

func TestAPIGetFileReturnsJSONStatuses(t *testing.T) {
	tests := []string{"wrong key", "no message"}
	for _, status := range tests {
		t.Run(status, func(t *testing.T) {
			restoreHandlerHooks(t)
			reserveFileDownloadFunc = func(key string, hashedKey string) (FileDownloadReservation, string, error) {
				return FileDownloadReservation{}, status, nil
			}

			req := httptest.NewRequest(http.MethodPost, "/api/getFile", strings.NewReader(`{"id":"`+testFileID+`","hashedKey":"`+testFileHash+`"}`))
			rec := httptest.NewRecorder()
			apiGetFile(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("apiGetFile() code = %d, want %d", rec.Code, http.StatusOK)
			}
			if !strings.Contains(rec.Body.String(), `"status":"`+status+`"`) {
				t.Fatalf("body = %s, want status %q", rec.Body.String(), status)
			}
		})
	}
}

func TestAPIGetFileRejectsBadPayload(t *testing.T) {
	restoreHandlerHooks(t)

	called := false
	reserveFileDownloadFunc = func(key string, hashedKey string) (FileDownloadReservation, string, error) {
		called = true
		return FileDownloadReservation{}, "ok", nil
	}

	req := httptest.NewRequest(http.MethodPost, "/api/getFile", strings.NewReader(`{"id":"","hashedKey":"`+testFileHash+`"}`))
	rec := httptest.NewRecorder()
	apiGetFile(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("apiGetFile() code = %d, want %d", rec.Code, http.StatusBadRequest)
	}
	if called {
		t.Fatal("reserveFileDownloadFunc should not be called for bad payload")
	}
}

// A real SHA-256, in the form a client actually uploads. A placeholder here
// would let a missing shape check pass unnoticed.
const validReadTokenHash = "ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb"

// --- v3 save wiring ----------------------------------------------------------
//
// resolveSaveScheme is unit-tested in isolation, which proves nothing about the
// handlers persisting the version they resolved. Dropping `Version: scheme`
// from either struct literal keeps every other test green and loses every v3
// secret. These are that guard.

func TestAPISaveSecretPersistsV3Scheme(t *testing.T) {
	restoreHandlerHooks(t)

	var stored StoredMessage
	saveToStorageFunc = func(value interface{}, duration time.Duration, views int) (string, error) {
		raw, _ := value.([]byte)
		if err := json.Unmarshal(raw, &stored); err != nil {
			t.Fatalf("stored payload is not StoredMessage JSON: %v", err)
		}
		return "msg-v3", nil
	}

	req := httptest.NewRequest(http.MethodPost, "/api/saveSecret",
		strings.NewReader(`{"secretMessage":"ciphertext","readTokenHash":"ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb","v":3,"duration":60}`))
	responseCode, response := apiSaveSecret(req)

	if responseCode != http.StatusOK || !strings.Contains(string(response), `"status":"ok"`) {
		t.Fatalf("apiSaveSecret() = (%d, %s), want ok", responseCode, response)
	}
	if stored.Version != secretSchemeV3 {
		t.Fatalf("stored Version = %d, want %d — a v3 upload was recorded as v2 and is now unreadable",
			stored.Version, secretSchemeV3)
	}
	if stored.HashedKey != validReadTokenHash {
		t.Fatalf("stored HashedKey = %q, want the uploaded hash", stored.HashedKey)
	}
}

func TestAPISaveSecretLegacyUploadStaysScheme0(t *testing.T) {
	restoreHandlerHooks(t)

	var stored StoredMessage
	saveToStorageFunc = func(value interface{}, duration time.Duration, views int) (string, error) {
		raw, _ := value.([]byte)
		_ = json.Unmarshal(raw, &stored)
		return "msg-v2", nil
	}

	req := httptest.NewRequest(http.MethodPost, "/api/saveSecret",
		strings.NewReader(`{"secretMessage":"ciphertext","hashedKey":"`+testHashedKey+`","duration":60}`))
	if code, _ := apiSaveSecret(req); code != http.StatusOK {
		t.Fatalf("legacy save rejected: code = %d", code)
	}
	if stored.Version != 0 || stored.HashedKey != testHashedKey {
		t.Fatalf("legacy record = %#v, want the token stored under scheme 0", stored)
	}
}

func TestAPISaveSecretFilePersistsV3Scheme(t *testing.T) {
	restoreHandlerHooks(t)

	originalDir := fileStorageDir
	fileStorageDir = t.TempDir()
	t.Cleanup(func() { fileStorageDir = originalDir })

	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	fileWriter, err := writer.CreateFormFile("file", "secret.enc")
	if err != nil {
		t.Fatalf("CreateFormFile error: %v", err)
	}
	if _, err := fileWriter.Write([]byte("encrypted file bytes")); err != nil {
		t.Fatalf("Write error: %v", err)
	}
	if err := writer.WriteField("readTokenHash", validReadTokenHash); err != nil {
		t.Fatalf("WriteField readTokenHash error: %v", err)
	}
	if err := writer.WriteField("v", "3"); err != nil {
		t.Fatalf("WriteField v error: %v", err)
	}
	if err := writer.WriteField("duration", "120"); err != nil {
		t.Fatalf("WriteField duration error: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("Close writer error: %v", err)
	}

	var record StoredFile
	setFileRecordFunc = func(storeKey string, value interface{}, duration time.Duration) (bool, error) {
		raw, _ := value.([]byte)
		if err := json.Unmarshal(raw, &record); err != nil {
			t.Fatalf("file record JSON error: %v", err)
		}
		return true, nil
	}
	incrementStoredFileCountersFunc = func(views int, now time.Time) error { return nil }

	req := httptest.NewRequest(http.MethodPost, "/api/saveFile", bytes.NewReader(body.Bytes()))
	req.Header.Set("Content-Type", writer.FormDataContentType())
	if code, _ := apiSaveSecretFile(req); code != http.StatusOK {
		t.Fatalf("v3 file save rejected: code = %d", code)
	}
	if record.Version != secretSchemeV3 {
		t.Fatalf("stored file Version = %d, want %d — v3 upload recorded as v2, file now undownloadable",
			record.Version, secretSchemeV3)
	}
	if record.HashedKey != validReadTokenHash {
		t.Fatalf("stored file HashedKey = %q, want the uploaded hash", record.HashedKey)
	}
}

// A v2 save carrying a malformed key would store a secret the read path can
// never accept, since apiGetMessage and consumeMessageFromStorage both require
// isValidHashedKey. Refusing it at save time is the difference between an error
// and a link that is dead on arrival.
func TestResolveSaveSchemeRejectsMalformedLegacyKey(t *testing.T) {
	if _, _, ok := resolveSaveScheme(testHashedKey, "", 0); !ok {
		t.Fatal("a well-formed legacy key should be accepted")
	}

	for _, bad := range []string{
		"",
		"tooshort",
		testHashedKey + "a",                  // too long
		testHashedKey[:len(testHashedKey)-1], // too short
		strings.ToUpper(testHashedKey),       // hex, but uppercase
		testHashedKey[:len(testHashedKey)-1] + "z", // right length, not hex
	} {
		if _, _, ok := resolveSaveScheme(bad, "", 0); ok {
			t.Fatalf("legacy key %q should be rejected", bad)
		}
	}
}

const testUploadID = "upload1CCCCCCCCCCCCCCC"

func useChunkedUploadStorage(t *testing.T) *redis.Client {
	t.Helper()
	restoreHandlerHooks(t)
	client := startTestRedis(t)
	originalRedis := fileUploadRedisFunc
	originalDir := fileStorageDir
	fileUploadRedisFunc = func() *redis.Client { return client }
	fileStorageDir = t.TempDir()
	t.Cleanup(func() {
		fileUploadRedisFunc = originalRedis
		fileStorageDir = originalDir
	})
	return client
}

func chunkRequest(uploadID string, index, chunks int, views string, body []byte) *http.Request {
	fields := map[string]string{"readTokenHash": testFileHash, "v": "3", "duration": "120"}
	if views != "" {
		fields["views"] = views
	}
	return chunkRequestWithFields(uploadID, index, chunks, fields, body)
}

func chunkRequestWithFields(uploadID string, index, chunks int, fields map[string]string, body []byte) *http.Request {
	var form bytes.Buffer
	writer := multipart.NewWriter(&form)
	for name, value := range fields {
		_ = writer.WriteField(name, value)
	}
	part, _ := writer.CreateFormFile("file", "encrypted.bin")
	_, _ = part.Write(body)
	_ = writer.Close()

	target := "/api/saveFile?u=" + uploadID + "&i=" + strconv.Itoa(index) + "&n=" + strconv.Itoa(chunks)
	req := httptest.NewRequest(http.MethodPost, target, &form)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	return req
}

func chunkBodies(sizes ...int) [][]byte {
	bodies := make([][]byte, len(sizes))
	for i, size := range sizes {
		bodies[i] = bytes.Repeat([]byte{byte('a' + i)}, size)
	}
	return bodies
}

func TestAPISaveFileChunkedStoresRecordOnlyAfterLastChunk(t *testing.T) {
	useChunkedUploadStorage(t)

	var record StoredFile
	var recordKey string
	var ttl time.Duration
	setFileRecordFunc = func(storeKey string, value interface{}, duration time.Duration) (bool, error) {
		recordKey, ttl = storeKey, duration
		if err := json.Unmarshal(value.([]byte), &record); err != nil {
			t.Fatalf("file record JSON error: %v", err)
		}
		return true, nil
	}
	counted := 0
	incrementStoredFileCountersFunc = func(views int, now time.Time) error {
		counted++
		return nil
	}

	bodies := chunkBodies(fileChunkBytes, fileChunkBytes, 1234)
	for i, body := range bodies[:2] {
		code, response := apiSaveSecretFile(chunkRequest(testUploadID, i, 3, "3", body))
		if code != http.StatusOK || string(response) != `{"status":"ok"}` {
			t.Fatalf("chunk %d: code %d response %s, want 200 {\"status\":\"ok\"}", i, code, response)
		}
		if recordKey != "" {
			t.Fatalf("file record created after chunk %d of 3", i)
		}
	}

	code, response := apiSaveSecretFile(chunkRequest(testUploadID, 2, 3, "3", bodies[2]))
	var final struct {
		Status string `json:"status"`
		NewId  string `json:"newId"`
	}
	if err := json.Unmarshal(response, &final); err != nil || code != http.StatusOK || final.Status != "ok" {
		t.Fatalf("last chunk: code %d response %s", code, response)
	}
	if final.NewId != recordKey || !isValidStorageID(final.NewId) {
		t.Fatalf("newId = %q, record key = %q", final.NewId, recordKey)
	}
	if record.HashedKey != testFileHash || record.Version != secretSchemeV3 || record.Views != 3 || ttl != 120*time.Second {
		t.Fatalf("record = %#v ttl %s, want v3 hash, 3 views, 120s", record, ttl)
	}
	if counted != 1 {
		t.Fatalf("stored-file counters incremented %d times, want 1", counted)
	}

	stored, err := os.ReadFile(record.FileUri)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if !bytes.Equal(stored, bytes.Join(bodies, nil)) {
		t.Fatalf("stored blob is %d bytes, want the %d chunk bytes in order", len(stored), fileChunkBytes*2+1234)
	}
	info, _ := os.Stat(record.FileUri)
	if until := time.Until(info.ModTime()); until < 110*time.Second || until > 130*time.Second {
		t.Fatalf("blob mtime is %s away, want the 120s expiry", until)
	}
}

func TestAPISaveFileChunkedResendsAreIdempotent(t *testing.T) {
	useChunkedUploadStorage(t)

	records := 0
	setFileRecordFunc = func(string, interface{}, time.Duration) (bool, error) {
		records++
		return true, nil
	}
	counted := 0
	incrementStoredFileCountersFunc = func(int, time.Time) error {
		counted++
		return nil
	}

	bodies := chunkBodies(fileChunkBytes, 10)
	for _, i := range []int{0, 0, 1} {
		if code, response := apiSaveSecretFile(chunkRequest(testUploadID, i, 2, "", bodies[i])); code != http.StatusOK {
			t.Fatalf("chunk %d: code %d response %s", i, code, response)
		}
	}
	_, first := apiSaveSecretFile(chunkRequest(testUploadID, 1, 2, "", bodies[1]))
	_, again := apiSaveSecretFile(chunkRequest(testUploadID, 0, 2, "", bodies[0]))
	if !strings.Contains(string(first), `"newId"`) || string(first) != string(again) {
		t.Fatalf("resent chunks answered %s and %s, want the same newId", first, again)
	}
	if records != 1 || counted != 1 {
		t.Fatalf("records %d, counters %d, want 1 each", records, counted)
	}

	entries, _ := os.ReadDir(fileStorageDir)
	if len(entries) != 1 {
		t.Fatalf("storage dir has %d files, want 1", len(entries))
	}
}

func TestAPISaveFileChunkedRejectsBadChunks(t *testing.T) {
	client := useChunkedUploadStorage(t)
	setFileRecordFunc = func(string, interface{}, time.Duration) (bool, error) {
		t.Fatal("no record may be created")
		return false, nil
	}

	if code, _ := apiSaveSecretFile(chunkRequest(testUploadID, 0, 2, "", chunkBodies(fileChunkBytes)[0])); code != http.StatusOK {
		t.Fatalf("first chunk code = %d", code)
	}

	noHash := chunkRequestWithFields(testUploadID, 1, 2, map[string]string{"v": "3", "duration": "120"}, []byte("x"))
	cases := map[string]*http.Request{
		"short middle chunk":  chunkRequest("upload2CCCCCCCCCCCCCCC", 0, 2, "", []byte("short")),
		"oversized chunk":     chunkRequest("upload3CCCCCCCCCCCCCCC", 0, 1, "", make([]byte, fileChunkBytes+1)),
		"too many chunks":     chunkRequest("upload4CCCCCCCCCCCCCCC", 0, maxFileChunks+1, "", []byte("x")),
		"index out of range":  chunkRequest(testUploadID, 2, 2, "", []byte("x")),
		"changed views":       chunkRequest(testUploadID, 1, 2, "2", []byte("x")),
		"changed chunk count": chunkRequest(testUploadID, 1, 3, "", []byte("x")),
		"missing hash field":  noHash,
		"malformed upload id": chunkRequest("short", 0, 1, "", []byte("x")),
		"empty last chunk":    chunkRequest(testUploadID, 1, 2, "", nil),
	}
	for name, req := range cases {
		code, response := apiSaveSecretFile(req)
		if code != http.StatusBadRequest || string(response) != `{"status":"error"}` {
			t.Errorf("%s: code %d response %s, want 400 error", name, code, response)
		}
	}

	upload, _, _ := loadFileUpload(client, testUploadID)
	if n, _ := client.SCard(getFileUploadChunksKey(testUploadID, upload.StoreKey)).Result(); n != 1 {
		t.Fatalf("recorded chunks = %d, want only the first", n)
	}
}

func TestAPISaveFileChunkedRejectsOutOfRangeLifetime(t *testing.T) {
	useChunkedUploadStorage(t)
	body := chunkBodies(fileChunkBytes)[0]

	cases := []struct {
		name, duration, views string
		want                  int
	}{
		{"duration 0", "0", "", http.StatusBadRequest},
		{"duration over max", "2592001", "", http.StatusBadRequest},
		{"views over max", "86400", "11", http.StatusBadRequest},
		{"views 0", "86400", "0", http.StatusBadRequest},
		{"valid", "2592000", "10", http.StatusOK},
	}
	for i, tc := range cases {
		fields := map[string]string{"readTokenHash": testFileHash, "v": "3", "duration": tc.duration}
		if tc.views != "" {
			fields["views"] = tc.views
		}
		uploadID := "lifetime" + strconv.Itoa(i) + "CCCCCCCCCCCCC"
		code, response := apiSaveSecretFile(chunkRequestWithFields(uploadID, 0, 2, fields, body))
		if code != tc.want {
			t.Errorf("%s: code %d response %s, want %d", tc.name, code, response, tc.want)
		}
	}
}

func TestAPISaveFileChunkedAbandonedUploadIsCleanedUp(t *testing.T) {
	client := useChunkedUploadStorage(t)

	if code, _ := apiSaveSecretFile(chunkRequest(testUploadID, 0, 2, "", chunkBodies(fileChunkBytes)[0])); code != http.StatusOK {
		t.Fatalf("first chunk code = %d", code)
	}
	if ttl, _ := client.TTL(getFileUploadKey(testUploadID)).Result(); ttl <= 0 || ttl > fileUploadTTL {
		t.Fatalf("upload TTL = %s, want within %s", ttl, fileUploadTTL)
	}

	if err := cleanupExpiredFiles(time.Now().UTC()); err != nil {
		t.Fatalf("cleanupExpiredFiles: %v", err)
	}
	if entries, _ := os.ReadDir(fileStorageDir); len(entries) != 1 {
		t.Fatalf("janitor removed an upload in progress")
	}
	if err := cleanupExpiredFiles(time.Now().UTC().Add(fileUploadTTL + time.Minute)); err != nil {
		t.Fatalf("cleanupExpiredFiles: %v", err)
	}
	if entries, _ := os.ReadDir(fileStorageDir); len(entries) != 0 {
		t.Fatalf("janitor kept an abandoned upload")
	}
}

func TestAPISaveFileChunkedConcurrentDuplicatesKeepTheFileExpiry(t *testing.T) {
	client := useChunkedUploadStorage(t)
	setFileRecordFunc = func(storeKey string, value interface{}, ttl time.Duration) (bool, error) {
		return client.SetNX(getFileStoreKey(storeKey), value, ttl).Result()
	}
	var counted atomic.Int64
	incrementStoredFileCountersFunc = func(int, time.Time) error {
		counted.Add(1)
		return nil
	}

	const uploads = 100
	body := []byte("the only chunk")
	for attempt := 0; attempt < uploads; attempt++ {
		uploadID, _ := generateStorageID()
		start := make(chan struct{})
		var wg sync.WaitGroup
		for range 2 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				fields := map[string]string{"readTokenHash": testFileHash, "v": "3", "duration": "86400"}
				code, response := apiSaveSecretFile(chunkRequestWithFields(uploadID, 0, 1, fields, body))
				for tries := 0; code == http.StatusServiceUnavailable && tries < 50; tries++ {
					time.Sleep(time.Millisecond)
					code, response = apiSaveSecretFile(chunkRequestWithFields(uploadID, 0, 1, fields, body))
				}
				var reply struct{ NewId string }
				_ = json.Unmarshal(response, &reply)
				if code != http.StatusOK || reply.NewId == "" {
					t.Errorf("duplicate chunk: code %d response %s", code, response)
				} else if exists, _ := client.Exists(getFileStoreKey(reply.NewId)).Result(); exists != 1 {
					t.Errorf("newId %s returned without its record", reply.NewId)
				}
			}()
		}
		close(start)
		wg.Wait()
	}

	if got := counted.Load(); got != uploads {
		t.Fatalf("stored-file counters incremented %d times for %d uploads", got, uploads)
	}
	entries, _ := os.ReadDir(fileStorageDir)
	if len(entries) != uploads {
		t.Fatalf("storage dir has %d blobs for %d uploads", len(entries), uploads)
	}
	shortened := 0
	for _, entry := range entries {
		info, _ := entry.Info()
		if time.Until(info.ModTime()) < 23*time.Hour {
			shortened++
		}
	}
	if shortened > 0 {
		t.Fatalf("%d of %d one-day blobs now expire within a day", shortened, uploads)
	}
}

func TestAPISaveFileChunkedNeverReturnsAnIDBeforeTheRecordExists(t *testing.T) {
	client := useChunkedUploadStorage(t)
	entered := make(chan struct{})
	release := make(chan struct{})
	failFirst := true
	setFileRecordFunc = func(storeKey string, value interface{}, ttl time.Duration) (bool, error) {
		if failFirst {
			failFirst = false
			close(entered)
			<-release
			return false, errors.New("redis went away")
		}
		return client.SetNX(getFileStoreKey(storeKey), value, ttl).Result()
	}
	var counted atomic.Int64
	incrementStoredFileCountersFunc = func(int, time.Time) error {
		counted.Add(1)
		return nil
	}

	send := func() (int, string) {
		code, response := apiSaveSecretFile(chunkRequest(testUploadID, 0, 1, "", []byte("the only chunk")))
		return code, string(response)
	}

	firstDone := make(chan string)
	go func() {
		code, response := send()
		firstDone <- strconv.Itoa(code) + " " + response
	}()
	<-entered

	code, response := send()
	if code != http.StatusServiceUnavailable || response != `{"status":"retry"}` {
		t.Fatalf("duplicate during completion: %d %s, want 503 retry", code, response)
	}
	close(release)
	if first := <-firstDone; first != `500 {"status":"error"}` {
		t.Fatalf("failed completion answered %s, want 500 error", first)
	}

	code, response = send()
	if code != http.StatusOK || !strings.Contains(response, `"newId"`) {
		t.Fatalf("retry after the failure: %d %s", code, response)
	}
	var reply struct{ NewId string }
	_ = json.Unmarshal([]byte(response), &reply)
	if exists, _ := client.Exists(getFileStoreKey(reply.NewId)).Result(); exists != 1 {
		t.Fatalf("newId %s returned without its record", reply.NewId)
	}
	if again, _ := send(); again != http.StatusOK || counted.Load() != 1 {
		t.Fatalf("resend after publishing: code %d, counters %d", again, counted.Load())
	}
}

func TestAPISaveFileChunkedAdoptsARecordFromAnInterruptedCompletion(t *testing.T) {
	client := useChunkedUploadStorage(t)
	setFileRecordFunc = func(storeKey string, value interface{}, ttl time.Duration) (bool, error) {
		return client.SetNX(getFileStoreKey(storeKey), value, ttl).Result()
	}
	counted := 0
	incrementStoredFileCountersFunc = func(int, time.Time) error {
		counted++
		return nil
	}

	body := chunkBodies(fileChunkBytes, 5)
	if code, _ := apiSaveSecretFile(chunkRequest(testUploadID, 0, 2, "", body[0])); code != http.StatusOK {
		t.Fatalf("first chunk code = %d", code)
	}
	upload, _, _ := loadFileUpload(client, testUploadID)
	record, _ := json.Marshal(StoredFile{Encrypted: true, FileUri: filepath.Join(fileStorageDir, upload.StoreKey+".enc"), HashedKey: testFileHash, Version: secretSchemeV3})
	if err := client.Set(getFileStoreKey(upload.StoreKey), record, time.Hour).Err(); err != nil {
		t.Fatalf("seed record: %v", err)
	}

	code, response := apiSaveSecretFile(chunkRequest(testUploadID, 1, 2, "", body[1]))
	if code != http.StatusOK || !strings.Contains(string(response), upload.StoreKey) {
		t.Fatalf("last chunk after an interrupted completion: %d %s", code, response)
	}
	if counted != 1 {
		t.Fatalf("counters incremented %d times for the adopted upload, want 1", counted)
	}
}

func TestAPISaveFileChunkedRejectsDifferentBytesForAClaimedChunk(t *testing.T) {
	client := useChunkedUploadStorage(t)
	entered := make(chan struct{})
	release := make(chan struct{})
	var recordKey string
	setFileRecordFunc = func(storeKey string, value interface{}, ttl time.Duration) (bool, error) {
		recordKey = storeKey
		ok, err := client.SetNX(getFileStoreKey(storeKey), value, ttl).Result()
		close(entered)
		<-release
		return ok, err
	}

	original := []byte("the bytes the client encrypted")
	firstDone := make(chan string)
	go func() {
		code, response := apiSaveSecretFile(chunkRequest(testUploadID, 0, 1, "", original))
		firstDone <- strconv.Itoa(code) + " " + string(response)
	}()
	<-entered

	code, response := apiSaveSecretFile(chunkRequest(testUploadID, 0, 1, "", []byte("different bytes, same length!!")))
	if code != http.StatusBadRequest {
		t.Fatalf("conflicting chunk during completion: %d %s, want 400", code, response)
	}
	close(release)
	if first := <-firstDone; !strings.HasPrefix(first, "200 ") || !strings.Contains(first, recordKey) {
		t.Fatalf("completion answered %s", first)
	}

	stored, _ := os.ReadFile(filepath.Join(fileStorageDir, recordKey+".enc"))
	if !bytes.Equal(stored, original) {
		t.Fatalf("published blob = %q, want the original chunk", stored)
	}
	if code, _ := apiSaveSecretFile(chunkRequest(testUploadID, 0, 1, "", original)); code != http.StatusOK {
		t.Fatalf("identical resend after publishing: code %d, want 200", code)
	}
}

func TestAPISaveFileChunkedResendAfterTheUploadRecordExpiredStartsANewUpload(t *testing.T) {
	client := useChunkedUploadStorage(t)
	setFileRecordFunc = func(storeKey string, value interface{}, ttl time.Duration) (bool, error) {
		return client.SetNX(getFileStoreKey(storeKey), value, ttl).Result()
	}

	body := []byte("the only chunk")
	_, first := apiSaveSecretFile(chunkRequest(testUploadID, 0, 1, "", body))
	var published struct{ NewId string }
	_ = json.Unmarshal(first, &published)

	_, again := apiSaveSecretFile(chunkRequest(testUploadID, 0, 1, "", body))
	if string(again) != string(first) || published.NewId == "" {
		t.Fatalf("identical resend after completion answered %s, want %s", again, first)
	}
	if code, _ := apiSaveSecretFile(chunkRequest(testUploadID, 0, 1, "5", body)); code != http.StatusBadRequest {
		t.Fatalf("resend with other settings after completion: code %d, want 400", code)
	}
	if code, response := apiSaveSecretFile(chunkRequest(testUploadID, 0, 1, "", []byte("other bytes, same size"))); code != http.StatusBadRequest {
		t.Fatalf("resend with other bytes after completion: %d %s, want 400", code, response)
	}
	if exists, _ := client.Exists(getFileUploadHashesKey(testUploadID)).Result(); exists != 0 {
		t.Fatal("a resend after completion claimed a chunk of a published upload")
	}

	if err := client.Del(getFileUploadKey(testUploadID), getFileStoreKey(published.NewId)).Err(); err != nil {
		t.Fatalf("expire upload and file records: %v", err)
	}
	code, response := apiSaveSecretFile(chunkRequest(testUploadID, 0, 1, "", body))
	var reply struct{ NewId string }
	_ = json.Unmarshal(response, &reply)
	if code != http.StatusOK || reply.NewId == "" || reply.NewId == published.NewId {
		t.Fatalf("resend after the upload record expired: %d %s, want a new id", code, response)
	}
	if exists, _ := client.Exists(getFileStoreKey(published.NewId)).Result(); exists != 0 {
		t.Fatalf("expired link %s came back to life", published.NewId)
	}
}

func TestAPISaveFileChunkedExpiredLinkNeverComesBack(t *testing.T) {
	client := useChunkedUploadStorage(t)
	setFileRecordFunc = func(k string, v interface{}, ttl time.Duration) (bool, error) {
		return client.SetNX(getFileStoreKey(k), v, ttl).Result()
	}
	counted := 0
	incrementStoredFileCountersFunc = func(int, time.Time) error {
		counted++
		return nil
	}
	publishFileUploadFunc = func(*redis.Client, string, FileUploadRecord) error {
		return errors.New("redis went away")
	}

	fields := map[string]string{"readTokenHash": testFileHash, "v": "3", "duration": "60"}
	send := func() (int, string, string) {
		code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 1, fields, []byte("the only chunk")))
		var reply struct{ NewId string }
		_ = json.Unmarshal(response, &reply)
		return code, string(response), reply.NewId
	}

	if code, response, _ := send(); code != http.StatusInternalServerError || response != `{"status":"error"}` {
		t.Fatalf("failed publication answered %d %s, want 500 error", code, response)
	}
	upload, _, _ := loadFileUpload(client, testUploadID)
	storeKey := upload.StoreKey
	if exists, _ := client.Exists(getFileStoreKey(storeKey)).Result(); exists != 1 {
		t.Fatalf("record %s missing after a failed publication", storeKey)
	}
	if counted != 0 {
		t.Fatalf("counters incremented %d times for an unpublished upload", counted)
	}

	publishFileUploadFunc = publishFileUpload
	if code, response, newID := send(); code != http.StatusOK || newID != storeKey {
		t.Fatalf("retry after the failed publication: %d %s, want the id %s", code, response, storeKey)
	}
	if counted != 1 {
		t.Fatalf("counters incremented %d times, want 1", counted)
	}
	if n, _ := client.Exists(getFileUploadChunksKey(testUploadID, storeKey), getFileUploadHashesKey(testUploadID)).Result(); n != 0 {
		t.Fatalf("%d upload working-state keys survived publication", n)
	}
	if published, _, _ := loadFileUpload(client, testUploadID); !published.Published || published.StoreKey != storeKey {
		t.Fatalf("upload record after publication = %#v, want published %s", published, storeKey)
	}

	if err := client.Del(getFileStoreKey(storeKey), getFileUploadKey(testUploadID)).Err(); err != nil {
		t.Fatalf("expire file and upload records: %v", err)
	}
	code, response, newID := send()
	if exists, _ := client.Exists(getFileStoreKey(storeKey)).Result(); exists != 0 {
		t.Fatalf("expired link %s came back to life (%d %s)", storeKey, code, response)
	}
	if code == http.StatusOK && newID == storeKey {
		t.Fatalf("resend after expiry answered the expired id %s", storeKey)
	}
}

// publishThenRewind publishes a two-chunk upload, then routes requests to a straggler that read the upload record
// just before publication; publication lands at its revealOn command.
func publishThenRewind(t *testing.T, client *redis.Client, revealOn string) (bodies [][]byte, newID string) {
	t.Helper()
	bodies = chunkBodies(fileChunkBytes, 5)
	if code, _ := apiSaveSecretFile(chunkRequest(testUploadID, 0, 2, "", bodies[0])); code != http.StatusOK {
		t.Fatalf("first chunk code = %d", code)
	}
	uploadRecord, err := client.Get(getFileUploadKey(testUploadID)).Result()
	if err != nil {
		t.Fatalf("read upload record: %v", err)
	}
	_, response := apiSaveSecretFile(chunkRequest(testUploadID, 1, 2, "", bodies[1]))
	var published struct{ NewId string }
	_ = json.Unmarshal(response, &published)
	if published.NewId == "" {
		t.Fatalf("last chunk answered %s, want a newId", response)
	}
	publishedRecord, err := client.Get(getFileUploadKey(testUploadID)).Result()
	if err != nil {
		t.Fatalf("read published upload record: %v", err)
	}

	if err := client.Set(getFileUploadKey(testUploadID), uploadRecord, fileUploadTTL).Err(); err != nil {
		t.Fatalf("hide publication: %v", err)
	}
	options := *client.Options()
	straggler := redis.NewClient(&options)
	t.Cleanup(func() { _ = straggler.Close() })
	reveal := func(cmds ...redis.Cmder) {
		for _, cmd := range cmds {
			if cmd.Name() == revealOn {
				_ = client.Set(getFileUploadKey(testUploadID), publishedRecord, fileUploadTTL).Err()
			}
		}
	}
	straggler.WrapProcess(func(process func(redis.Cmder) error) func(redis.Cmder) error {
		return func(cmd redis.Cmder) error {
			reveal(cmd)
			return process(cmd)
		}
	})
	straggler.WrapProcessPipeline(func(process func([]redis.Cmder) error) func([]redis.Cmder) error {
		return func(cmds []redis.Cmder) error {
			reveal(cmds...)
			return process(cmds)
		}
	})
	fileUploadRedisFunc = func() *redis.Client { return straggler }
	return bodies, published.NewId
}

func TestAPISaveFileChunkedStragglerAfterPublicationGetsTheID(t *testing.T) {
	client := useChunkedUploadStorage(t)
	setFileRecordFunc = func(k string, v interface{}, ttl time.Duration) (bool, error) {
		return client.SetNX(getFileStoreKey(k), v, ttl).Result()
	}
	counted := 0
	incrementStoredFileCountersFunc = func(int, time.Time) error {
		counted++
		return nil
	}

	body, publishedID := publishThenRewind(t, client, "pttl")
	code, response := apiSaveSecretFile(chunkRequest(testUploadID, 1, 2, "", body[1]))
	var reply struct{ NewId string }
	_ = json.Unmarshal(response, &reply)
	if code != http.StatusOK || reply.NewId != publishedID {
		t.Fatalf("straggler after publication: %d %s, want the published id %s", code, response, publishedID)
	}
	if counted != 1 {
		t.Fatalf("counters incremented %d times, want 1", counted)
	}

	if code, response := apiSaveSecretFile(chunkRequest(testUploadID, 1, 2, "", bytes.Repeat([]byte("z"), 5))); code != http.StatusBadRequest {
		t.Fatalf("resend with other bytes after publication: %d %s, want 400", code, response)
	}
}

func TestAPISaveFileChunkedStragglerCannotAlterAPublishedBlob(t *testing.T) {
	client := useChunkedUploadStorage(t)
	setFileRecordFunc = func(k string, v interface{}, ttl time.Duration) (bool, error) {
		return client.SetNX(getFileStoreKey(k), v, ttl).Result()
	}

	body, publishedID := publishThenRewind(t, client, "hsetnx")
	if code, response := apiSaveSecretFile(chunkRequest(testUploadID, 1, 2, "", bytes.Repeat([]byte("z"), 5))); code != http.StatusBadRequest {
		t.Fatalf("straggler with other bytes after publication: %d %s, want 400", code, response)
	}
	stored, err := os.ReadFile(filepath.Join(fileStorageDir, publishedID+".enc"))
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if !bytes.Equal(stored, bytes.Join(body, nil)) {
		t.Fatal("a straggler rewrote the published blob")
	}
}

func TestAPISaveFileChunkedDuplicateRacingPublicationGetsTheID(t *testing.T) {
	client := useChunkedUploadStorage(t)

	body := chunkBodies(fileChunkBytes, 5)
	if code, _ := apiSaveSecretFile(chunkRequest(testUploadID, 0, 2, "", body[0])); code != http.StatusOK {
		t.Fatalf("first chunk code = %d", code)
	}
	upload, _, _ := loadFileUpload(client, testUploadID)
	upload.Hashes, _ = loadFileUploadHashes(client, testUploadID)

	var publishOnce sync.Once
	publishAfterClaim := func(cmds ...redis.Cmder) {
		for _, cmd := range cmds {
			if cmd.Name() == "hsetnx" {
				publishOnce.Do(func() {
					if err := publishFileUpload(client, testUploadID, upload); err != nil {
						t.Errorf("publish: %v", err)
					}
				})
			}
		}
	}
	options := *client.Options()
	duplicate := redis.NewClient(&options)
	t.Cleanup(func() { _ = duplicate.Close() })
	duplicate.WrapProcess(func(process func(redis.Cmder) error) func(redis.Cmder) error {
		return func(cmd redis.Cmder) error {
			err := process(cmd)
			publishAfterClaim(cmd)
			return err
		}
	})
	duplicate.WrapProcessPipeline(func(process func([]redis.Cmder) error) func([]redis.Cmder) error {
		return func(cmds []redis.Cmder) error {
			err := process(cmds)
			publishAfterClaim(cmds...)
			return err
		}
	})
	fileUploadRedisFunc = func() *redis.Client { return duplicate }

	code, response := apiSaveSecretFile(chunkRequest(testUploadID, 0, 2, "", body[0]))
	var reply struct{ NewId string }
	_ = json.Unmarshal(response, &reply)
	if code != http.StatusOK || reply.NewId != upload.StoreKey {
		t.Fatalf("duplicate racing publication: %d %s, want the published id %s", code, response, upload.StoreKey)
	}
}

func TestAPISaveFileChunkedDuplicateLoadingDuringPublicationGetsTheID(t *testing.T) {
	for _, publishBeforeLoad := range []bool{true, false} {
		t.Run("publish before load "+strconv.FormatBool(publishBeforeLoad), func(t *testing.T) {
			client := useChunkedUploadStorage(t)

			body := chunkBodies(fileChunkBytes, 5)
			if code, _ := apiSaveSecretFile(chunkRequest(testUploadID, 0, 2, "", body[0])); code != http.StatusOK {
				t.Fatalf("first chunk code = %d", code)
			}
			upload, _, _ := loadFileUpload(client, testUploadID)
			upload.Hashes, _ = loadFileUploadHashes(client, testUploadID)

			var publishOnce sync.Once
			publish := func() {
				publishOnce.Do(func() {
					if err := publishFileUpload(client, testUploadID, upload); err != nil {
						t.Errorf("publish: %v", err)
					}
				})
			}
			options := *client.Options()
			duplicate := redis.NewClient(&options)
			t.Cleanup(func() { _ = duplicate.Close() })
			duplicate.WrapProcess(func(process func(redis.Cmder) error) func(redis.Cmder) error {
				return func(cmd redis.Cmder) error {
					args := cmd.Args()
					loadsUpload := cmd.Name() == "get" && len(args) > 1 && args[1] == getFileUploadKey(testUploadID)
					if loadsUpload && publishBeforeLoad {
						publish()
					}
					err := process(cmd)
					if loadsUpload {
						publish()
					}
					return err
				}
			})
			fileUploadRedisFunc = func() *redis.Client { return duplicate }

			code, response := apiSaveSecretFile(chunkRequest(testUploadID, 0, 2, "", body[0]))
			var reply struct{ NewId string }
			_ = json.Unmarshal(response, &reply)
			if code != http.StatusOK || reply.NewId != upload.StoreKey {
				t.Fatalf("duplicate loading during publication: %d %s, want the published id %s", code, response, upload.StoreKey)
			}
			if entries, _ := os.ReadDir(fileStorageDir); len(entries) != 1 {
				t.Fatalf("storage dir has %d blobs, want only the published one", len(entries))
			}
		})
	}
}

func TestAPISaveFileChunkedNeverPublishesAFileWhoseRecordVanished(t *testing.T) {
	client := useChunkedUploadStorage(t)
	setFileRecordFunc = func(k string, v interface{}, ttl time.Duration) (bool, error) {
		return client.SetNX(getFileStoreKey(k), v, ttl).Result()
	}

	body := chunkBodies(fileChunkBytes, 5)
	if code, _ := apiSaveSecretFile(chunkRequest(testUploadID, 0, 2, "", body[0])); code != http.StatusOK {
		t.Fatalf("first chunk code = %d", code)
	}
	if err := client.Del(getFileUploadKey(testUploadID)).Err(); err != nil {
		t.Fatalf("evict upload record: %v", err)
	}

	code, response := apiSaveSecretFile(chunkRequest(testUploadID, 1, 2, "", body[1]))
	if code != http.StatusOK || string(response) != `{"status":"ok"}` {
		t.Fatalf("chunk 1 after the upload record vanished: %d %s, want 200 without newId", code, response)
	}
	records, _ := client.Keys(getFileStoreKey("*")).Result()
	for _, key := range records {
		var record StoredFile
		value, _ := client.Get(key).Bytes()
		_ = json.Unmarshal(value, &record)
		if stored, _ := os.ReadFile(record.FileUri); !bytes.Equal(stored, bytes.Join(body, nil)) {
			t.Fatalf("published blob %s differs from the chunks sent", record.FileUri)
		}
	}
	if len(records) != 0 {
		t.Fatalf("file records %v published for an upload that lost its record", records)
	}

	code, response = apiSaveSecretFile(chunkRequest("fresh1CCCCCCCCCCCCCCCC", 0, 1, "", []byte("the only chunk")))
	if code != http.StatusOK || !strings.Contains(string(response), `"newId"`) {
		t.Fatalf("fresh upload after an evicted one: %d %s", code, response)
	}
}

func TestAPISaveFileChunkedParallelSliceStartingTheUploadIsNotDeclined(t *testing.T) {
	client := useChunkedUploadStorage(t)
	setFileRecordFunc = func(k string, v interface{}, ttl time.Duration) (bool, error) {
		return client.SetNX(getFileStoreKey(k), v, ttl).Result()
	}

	body := chunkBodies(fileChunkBytes, 5)
	parallelSent := false
	options := *client.Options()
	first := redis.NewClient(&options)
	t.Cleanup(func() { _ = first.Close() })
	first.WrapProcess(func(process func(redis.Cmder) error) func(redis.Cmder) error {
		return func(cmd redis.Cmder) error {
			err := process(cmd)
			args := cmd.Args()
			if !parallelSent && err == redis.Nil && cmd.Name() == "get" && len(args) > 1 && args[1] == getFileUploadKey(testUploadID) {
				parallelSent = true
				if code, response := apiSaveSecretFile(chunkRequest(testUploadID, 1, 2, "", body[1])); code != http.StatusOK {
					t.Errorf("parallel slice: %d %s", code, response)
				}
			}
			return err
		}
	})
	fileUploadRedisFunc = func() *redis.Client { return first }

	code, response := apiSaveSecretFile(chunkRequest(testUploadID, 0, 2, "", body[0]))
	if !parallelSent {
		t.Fatal("the parallel slice never ran")
	}
	if code != http.StatusOK {
		t.Fatalf("first slice racing a parallel one: %d %s, want 200", code, response)
	}
	var reply struct{ NewId string }
	if _ = json.Unmarshal(response, &reply); reply.NewId == "" {
		_, response = apiSaveSecretFile(chunkRequest(testUploadID, 1, 2, "", body[1]))
		_ = json.Unmarshal(response, &reply)
	}
	if reply.NewId == "" {
		t.Fatalf("upload never completed: %s", response)
	}
	stored, _ := os.ReadFile(filepath.Join(fileStorageDir, reply.NewId+".enc"))
	if !bytes.Equal(stored, bytes.Join(body, nil)) {
		t.Fatalf("published blob is %d bytes, want the %d bytes sent", len(stored), fileChunkBytes+5)
	}
	if entries, _ := os.ReadDir(fileStorageDir); len(entries) != 1 {
		t.Fatalf("storage dir has %d blobs, want only the published one", len(entries))
	}
}

func sha256Hex(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func useRedisForRequests(t *testing.T, client *redis.Client) {
	t.Helper()
	restoreHandlerHooks(t)

	originalSaveRequest := saveRequestFunc
	originalAnswerRequest := answerRequestFunc
	originalCancelRequest := cancelRequestFunc
	saveRequestFunc = func(id string, request SecretRequest) (string, error) {
		return saveRequestWithClient(client, id, request)
	}
	answerRequestFunc = func(id, answerToken, message string) (string, int, error) {
		return answerRequestWithClient(client, id, answerToken, message)
	}
	cancelRequestFunc = func(id, readToken string) (string, error) {
		return cancelRequestWithClient(client, id, readToken)
	}
	consumeMessageFromStorageFunc = func(key, hashedKey string) (StoredMessage, int, int, string, error) {
		return consumeMessageFromStorageWithClient(client, key, hashedKey)
	}
	t.Cleanup(func() {
		saveRequestFunc = originalSaveRequest
		answerRequestFunc = originalAnswerRequest
		cancelRequestFunc = originalCancelRequest
	})
}

func saveTestRequest(t *testing.T, client *redis.Client, request SecretRequest) string {
	t.Helper()

	status, err := saveRequestWithClient(client, testRequestID, request)
	if err != nil || status != "ok" {
		t.Fatalf("saveRequestWithClient() = %q, %v, want ok", status, err)
	}
	return testRequestID
}

func postRequestAPI(t *testing.T, handler func(*http.Request) (int, []byte), path, body string) (int, map[string]interface{}) {
	t.Helper()

	code, raw := handler(httptest.NewRequest(http.MethodPost, path, strings.NewReader(body)))
	var decoded map[string]interface{}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("response %s is not JSON: %v", raw, err)
	}
	return code, decoded
}

func TestRequestAnswerGetRoundTrip(t *testing.T) {
	client := startTestRedis(t)
	useRedisForRequests(t, client)

	readToken := strings.Repeat("a", hashedKeyHexLen)
	answerToken := strings.Repeat("b", hashedKeyHexLen)
	_, created := postRequestAPI(t, apiRequestSecret, "/api/request",
		`{"id":"`+testRequestID+`","readTokenHash":"`+sha256Hex(readToken)+`","answerTokenHash":"`+sha256Hex(answerToken)+`","duration":3600,"expiry":"`+expiryFor(3600)+`"}`)
	id, _ := created["newId"].(string)
	if created["status"] != "ok" || id != testRequestID {
		t.Fatalf("create response = %v, want ok with the client's id", created)
	}
	if ttl := client.TTL(getRequestKey(id)).Val(); ttl <= 0 || ttl > time.Hour {
		t.Fatalf("request ttl = %s, want within 1h", ttl)
	}

	if client.Exists(getStoreKey(id)).Val() != 0 {
		t.Fatal("a waiting request must not exist as a secret")
	}

	_, answered := postRequestAPI(t, apiAnswerRequest, "/api/answer",
		`{"id":"`+id+`","answerToken":"`+answerToken+`","secretMessage":"ciphertext"}`)
	if answered["status"] != "ok" || answered["expiresIn"] != float64(3600) {
		t.Fatalf("answer response = %v, want ok with expiresIn 3600", answered)
	}
	if client.Exists(getRequestKey(id)).Val() != 0 {
		t.Fatal("request record must be deleted by the answer")
	}
	if ttl := client.TTL(getStoreKey(id)).Val(); ttl <= 0 || ttl > time.Hour {
		t.Fatalf("answer ttl = %s, want within the request's 1h", ttl)
	}

	if client.Exists(getStoreKey(id)).Val() != 1 {
		t.Fatal("answered request must exist as a secret, which is what /api/secretStatus checks")
	}

	_, wrongRead := postRequestAPI(t, apiGetMessage, "/api/get", `{"id":"`+id+`","hashedKey":"`+answerToken+`"}`)
	if wrongRead["status"] != "wrong key" {
		t.Fatalf("answer token must not read the answer, got %v", wrongRead)
	}

	_, read := postRequestAPI(t, apiGetMessage, "/api/get", `{"id":"`+id+`","hashedKey":"`+readToken+`"}`)
	if read["status"] != "ok" || read["cryptedMessage"] != "ciphertext" {
		t.Fatalf("get response = %v, want the ciphertext", read)
	}

	_, again := postRequestAPI(t, apiGetMessage, "/api/get", `{"id":"`+id+`","hashedKey":"`+readToken+`"}`)
	if again["status"] != "no message" {
		t.Fatalf("second read = %v, want no message", again)
	}
}

func TestAnswerRequestRejectsWrongTokenAndKeepsRequest(t *testing.T) {
	client := startTestRedis(t)
	useRedisForRequests(t, client)

	answerToken := strings.Repeat("b", hashedKeyHexLen)
	id := saveTestRequest(t, client, SecretRequest{
		ReadTokenHash:   sha256Hex(strings.Repeat("a", hashedKeyHexLen)),
		AnswerTokenHash: sha256Hex(answerToken),
		Duration:        60,
	})

	_, wrong := postRequestAPI(t, apiAnswerRequest, "/api/answer",
		`{"id":"`+id+`","answerToken":"`+strings.Repeat("c", hashedKeyHexLen)+`","secretMessage":"x"}`)
	if wrong["status"] != "wrong key" {
		t.Fatalf("wrong token response = %v, want wrong key", wrong)
	}
	if client.Exists(getRequestKey(id)).Val() != 1 || client.Exists(getStoreKey(id)).Val() != 0 {
		t.Fatal("a wrong token must leave the request pending and write no answer")
	}

	_, hashAsToken := postRequestAPI(t, apiAnswerRequest, "/api/answer",
		`{"id":"`+id+`","answerToken":"`+sha256Hex(answerToken)+`","secretMessage":"x"}`)
	if hashAsToken["status"] != "wrong key" {
		t.Fatalf("the stored hash must not work as a token, got %v", hashAsToken)
	}
}

func TestAnswerRequestOnlyOnce(t *testing.T) {
	client := startTestRedis(t)
	useRedisForRequests(t, client)

	answerToken := strings.Repeat("b", hashedKeyHexLen)
	id := saveTestRequest(t, client, SecretRequest{
		ReadTokenHash:   sha256Hex(strings.Repeat("a", hashedKeyHexLen)),
		AnswerTokenHash: sha256Hex(answerToken),
		Duration:        60,
	})
	body := `{"id":"` + id + `","answerToken":"` + answerToken + `","secretMessage":"first"}`

	_, first := postRequestAPI(t, apiAnswerRequest, "/api/answer", body)
	_, second := postRequestAPI(t, apiAnswerRequest, "/api/answer", strings.Replace(body, "first", "second", 1))
	if first["status"] != "ok" || second["status"] != "no message" {
		t.Fatalf("answers = %v then %v, want ok then no message", first, second)
	}

	var stored StoredMessage
	raw, _ := client.Get(getStoreKey(id)).Result()
	if err := json.Unmarshal([]byte(raw), &stored); err != nil {
		t.Fatalf("stored answer is not StoredMessage JSON: %v", err)
	}
	if stored.Message != "first" || stored.Version != secretSchemeV3 || !stored.Encrypted || stored.Views != 0 {
		t.Fatalf("stored answer = %+v, want the first answer as a single-view v3 record", stored)
	}
}

func TestAnswerRequestConcurrentAnswersWriteOne(t *testing.T) {
	client := startTestRedis(t)

	answerToken := strings.Repeat("b", hashedKeyHexLen)
	id := saveTestRequest(t, client, SecretRequest{
		ReadTokenHash:   sha256Hex(strings.Repeat("a", hashedKeyHexLen)),
		AnswerTokenHash: sha256Hex(answerToken),
		Duration:        60,
	})

	var wg sync.WaitGroup
	var accepted int32
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			status, _, _ := answerRequestWithClient(client, id, answerToken, "ciphertext")
			if status == "ok" {
				atomic.AddInt32(&accepted, 1)
			}
		}()
	}
	wg.Wait()

	if accepted != 1 {
		t.Fatalf("accepted answers = %d, want exactly 1", accepted)
	}
}

func TestAnswerRequestUnknownOrExpiredID(t *testing.T) {
	client := startTestRedis(t)
	useRedisForRequests(t, client)

	_, unknown := postRequestAPI(t, apiAnswerRequest, "/api/answer",
		`{"id":"`+testRequestID+`","answerToken":"`+testHashedKey+`","secretMessage":"x"}`)
	if unknown["status"] != "no message" {
		t.Fatalf("unknown id response = %v, want no message", unknown)
	}

	id := saveTestRequest(t, client, SecretRequest{
		ReadTokenHash:   sha256Hex(testHashedKey),
		AnswerTokenHash: sha256Hex(testHashedKey),
		Duration:        1,
	})
	time.Sleep(1200 * time.Millisecond)

	_, expired := postRequestAPI(t, apiAnswerRequest, "/api/answer",
		`{"id":"`+id+`","answerToken":"`+testHashedKey+`","secretMessage":"x"}`)
	if expired["status"] != "no message" {
		t.Fatalf("expired request response = %v, want no message", expired)
	}
}

func TestAPIRequestSecretClampsDurationAndRejectsMalformedHashes(t *testing.T) {
	restoreHandlerHooks(t)

	var saved SecretRequest
	saveRequestFunc = func(_ string, request SecretRequest) (string, error) {
		saved = request
		return "ok", nil
	}
	t.Cleanup(func() { saveRequestFunc = saveRequest })

	for duration, want := range map[int]int{0: defaultDuration, -5: defaultDuration, 604801: defaultDuration, 604800: 604800, 60: 60} {
		_, response := postRequestAPI(t, apiRequestSecret, "/api/request",
			`{"id":"`+testRequestID+`","readTokenHash":"`+testHashedKey+`","answerTokenHash":"`+testFileHash+`","duration":`+strconv.Itoa(duration)+`,"expiry":"`+expiryFor(want)+`"}`)
		if response["status"] != "ok" || saved.Duration != want {
			t.Fatalf("duration %d -> response %v, stored %d, want ok and %d", duration, response, saved.Duration, want)
		}
	}
	if saved.ReadTokenHash != testHashedKey || saved.AnswerTokenHash != testFileHash {
		t.Fatalf("stored hashes = %+v, want the submitted ones", saved)
	}

	saveRequestFunc = func(string, SecretRequest) (string, error) {
		t.Fatal("malformed request reached storage")
		return "", nil
	}
	for _, body := range []string{
		``,
		`not json`,
		`{}`,
		`{"id":"` + testRequestID + `","readTokenHash":"` + testHashedKey + `"}`,
		`{"id":"` + testRequestID + `","readTokenHash":"` + testHashedKey + `","answerTokenHash":"short"}`,
		`{"id":"` + testRequestID + `","readTokenHash":"` + strings.ToUpper(testHashedKey) + `","answerTokenHash":"` + testFileHash + `"}`,
		`{"readTokenHash":"` + testHashedKey + `","answerTokenHash":"` + testFileHash + `"}`,
		`{"id":"short","readTokenHash":"` + testHashedKey + `","answerTokenHash":"` + testFileHash + `"}`,
		`{"id":"` + testRequestID + `+","readTokenHash":"` + testHashedKey + `","answerTokenHash":"` + testFileHash + `"}`,
	} {
		_, response := postRequestAPI(t, apiRequestSecret, "/api/request", body)
		if response["status"] != "error" {
			t.Fatalf("body %q -> %v, want error", body, response)
		}
	}
}

func TestAPIAnswerRejectsMalformedInput(t *testing.T) {
	restoreHandlerHooks(t)
	answerRequestFunc = func(string, string, string) (string, int, error) {
		t.Fatal("malformed answer reached storage")
		return "", 0, nil
	}
	t.Cleanup(func() { answerRequestFunc = answerRequest })

	cases := map[string]string{
		`{}`: "no message",
		`{"id":"short","answerToken":"` + testHashedKey + `","secretMessage":"x"}`: "no message",
		`{"id":"` + testRequestID + `","answerToken":"short","secretMessage":"x"}`: "wrong key",
		`{"id":"` + testRequestID + `","answerToken":"` + testHashedKey + `"}`:     "error",
		`garbage`: "error",
	}
	for body, want := range cases {
		_, response := postRequestAPI(t, apiAnswerRequest, "/api/answer", body)
		if response["status"] != want {
			t.Fatalf("body %q -> %v, want %s", body, response, want)
		}
	}

	oversized := `{"id":"` + testRequestID + `","answerToken":"` + testHashedKey + `","secretMessage":"` + strings.Repeat("a", maxSaveSecretBodyBytes) + `"}`
	_, response := postRequestAPI(t, apiAnswerRequest, "/api/answer", oversized)
	if response["status"] != "error" {
		t.Fatalf("oversized body -> %v, want error", response)
	}
}

func TestAPIAnswerRetryOnContention(t *testing.T) {
	restoreHandlerHooks(t)
	answerRequestFunc = func(string, string, string) (string, int, error) {
		return "retry", 0, errConsumeMessageContention
	}
	t.Cleanup(func() { answerRequestFunc = answerRequest })

	code, response := postRequestAPI(t, apiAnswerRequest, "/api/answer",
		`{"id":"`+testRequestID+`","answerToken":"`+testHashedKey+`","secretMessage":"x"}`)
	if code != http.StatusServiceUnavailable || response["status"] != "retry" {
		t.Fatalf("got %d %v, want 503 retry", code, response)
	}
}

func TestRequestRejectsIDAlreadyUsed(t *testing.T) {
	client := startTestRedis(t)
	useRedisForRequests(t, client)

	body := `{"id":"` + testRequestID + `","readTokenHash":"` + testHashedKey + `","answerTokenHash":"` + testFileHash + `","duration":60,"expiry":"` + expiryFor(60) + `"}`

	if err := client.Set(getStoreKey(testRequestID), "secret", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}
	_, usedBySecret := postRequestAPI(t, apiRequestSecret, "/api/request", body)
	if usedBySecret["status"] != "exists" || client.Exists(getRequestKey(testRequestID)).Val() != 0 {
		t.Fatalf("id used by a secret -> %v, want exists and no request", usedBySecret)
	}
	client.Del(getStoreKey(testRequestID))

	_, first := postRequestAPI(t, apiRequestSecret, "/api/request", body)
	_, second := postRequestAPI(t, apiRequestSecret, "/api/request", body)
	if first["status"] != "ok" || second["status"] != "exists" {
		t.Fatalf("same id twice -> %v then %v, want ok then exists", first, second)
	}
}

func TestCancelRequestDeletesPendingRequestAndKeepsIDBlocked(t *testing.T) {
	client := startTestRedis(t)
	useRedisForRequests(t, client)

	readToken := strings.Repeat("a", hashedKeyHexLen)
	answerToken := strings.Repeat("b", hashedKeyHexLen)
	createBody := `{"id":"` + testRequestID + `","readTokenHash":"` + sha256Hex(readToken) + `","answerTokenHash":"` + sha256Hex(answerToken) + `","duration":3600,"expiry":"` + expiryFor(3600) + `"}`
	cancelBody := `{"id":"` + testRequestID + `","cancel":"` + readToken + `"}`

	if _, created := postRequestAPI(t, apiRequestSecret, "/api/request", createBody); created["status"] != "ok" {
		t.Fatalf("create = %v, want ok", created)
	}
	_, cancelled := postRequestAPI(t, apiRequestSecret, "/api/request", cancelBody)
	if cancelled["status"] != "ok" || cancelled["newId"] != "0" {
		t.Fatalf("cancel = %v, want ok with newId 0", cancelled)
	}
	_, answered := postRequestAPI(t, apiAnswerRequest, "/api/answer",
		`{"id":"`+testRequestID+`","answerToken":"`+answerToken+`","secretMessage":"x"}`)
	if answered["status"] != "no message" {
		t.Fatalf("answer after cancel = %v, want no message", answered)
	}
	if _, again := postRequestAPI(t, apiRequestSecret, "/api/request", createBody); again["status"] != "exists" {
		t.Fatalf("re-register after cancel = %v, want exists", again)
	}
	if _, second := postRequestAPI(t, apiRequestSecret, "/api/request", cancelBody); second["status"] != "no message" {
		t.Fatalf("second cancel = %v, want no message", second)
	}
}

func TestCancelRequestRejectsWrongTokenAndLeavesAnsweredRequest(t *testing.T) {
	client := startTestRedis(t)
	useRedisForRequests(t, client)

	readToken := strings.Repeat("a", hashedKeyHexLen)
	answerToken := strings.Repeat("b", hashedKeyHexLen)
	id := saveTestRequest(t, client, SecretRequest{
		ReadTokenHash:   sha256Hex(readToken),
		AnswerTokenHash: sha256Hex(answerToken),
		Duration:        3600,
	})

	_, wrong := postRequestAPI(t, apiRequestSecret, "/api/request",
		`{"id":"`+id+`","cancel":"`+strings.Repeat("c", hashedKeyHexLen)+`"}`)
	if wrong["status"] != "wrong key" || client.Exists(getRequestKey(id)).Val() != 1 {
		t.Fatalf("wrong token cancel = %v, want wrong key and the request kept", wrong)
	}

	_, answered := postRequestAPI(t, apiAnswerRequest, "/api/answer",
		`{"id":"`+id+`","answerToken":"`+answerToken+`","secretMessage":"ciphertext"}`)
	if answered["status"] != "ok" {
		t.Fatalf("answer after wrong cancel = %v, want ok", answered)
	}
	_, cancelled := postRequestAPI(t, apiRequestSecret, "/api/request", `{"id":"`+id+`","cancel":"`+readToken+`"}`)
	if cancelled["status"] != "no message" || client.Exists(getStoreKey(id)).Val() != 1 {
		t.Fatalf("cancel after answer = %v, want no message and the answer kept", cancelled)
	}
}

func TestRequestIDCannotBeReusedAfterAnswerOrExpiry(t *testing.T) {
	client := startTestRedis(t)
	useRedisForRequests(t, client)

	readToken := strings.Repeat("a", hashedKeyHexLen)
	answerToken := strings.Repeat("b", hashedKeyHexLen)
	create := func(readHash string) string {
		_, response := postRequestAPI(t, apiRequestSecret, "/api/request",
			`{"id":"`+testRequestID+`","readTokenHash":"`+readHash+`","answerTokenHash":"`+sha256Hex(answerToken)+`","duration":3600,"expiry":"`+expiryFor(3600)+`"}`)
		status, _ := response["status"].(string)
		return status
	}

	if status := create(sha256Hex(readToken)); status != "ok" {
		t.Fatalf("create = %q, want ok", status)
	}
	if ttl := client.TTL(getRequestSeenKey(testRequestID)).Val(); ttl <= time.Hour+requestIDReuseBlock-time.Minute {
		t.Fatalf("marker ttl = %s, want duration plus the reuse block", ttl)
	}
	postRequestAPI(t, apiAnswerRequest, "/api/answer",
		`{"id":"`+testRequestID+`","answerToken":"`+answerToken+`","secretMessage":"ciphertext"}`)
	postRequestAPI(t, apiGetMessage, "/api/get", `{"id":"`+testRequestID+`","hashedKey":"`+readToken+`"}`)

	if status := create(sha256Hex("c")); status != "exists" || client.Exists(getRequestKey(testRequestID)).Val() != 0 {
		t.Fatalf("reuse after answer = %q, want exists and no request", status)
	}

	client.Del(getStoreKey(testRequestID), getRequestKey(testRequestID))
	if status := create(sha256Hex("d")); status != "exists" || client.Exists(getRequestKey(testRequestID)).Val() != 0 {
		t.Fatalf("reuse after expiry = %q, want exists and no request", status)
	}
}

func TestRequestConcurrentSameIDCreatesOne(t *testing.T) {
	client := startTestRedis(t)

	var wg sync.WaitGroup
	var created int32
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			status, _ := saveRequestWithClient(client, testRequestID, SecretRequest{ReadTokenHash: testHashedKey, AnswerTokenHash: testFileHash, Duration: 60})
			if status == "ok" {
				atomic.AddInt32(&created, 1)
			}
		}()
	}
	wg.Wait()

	if created != 1 {
		t.Fatalf("created requests = %d, want exactly 1", created)
	}
}

func TestAnswerRequestNeverOverwritesExistingSecret(t *testing.T) {
	client := startTestRedis(t)

	answerToken := strings.Repeat("b", hashedKeyHexLen)
	id := saveTestRequest(t, client, SecretRequest{
		ReadTokenHash:   sha256Hex(strings.Repeat("a", hashedKeyHexLen)),
		AnswerTokenHash: sha256Hex(answerToken),
		Duration:        60,
	})
	if err := client.Set(getStoreKey(id), "existing", time.Minute).Err(); err != nil {
		t.Fatal(err)
	}

	status, _, err := answerRequestWithClient(client, id, answerToken, "answer")
	if err != nil || status != "no message" {
		t.Fatalf("answer = %q, %v, want no message", status, err)
	}
	if got := client.Get(getStoreKey(id)).Val(); got != "existing" {
		t.Fatalf("stored secret = %q, want it untouched", got)
	}
}

func TestAPIRequestSecretRetryOnContention(t *testing.T) {
	restoreHandlerHooks(t)
	saveRequestFunc = func(string, SecretRequest) (string, error) {
		return "error", errConsumeMessageContention
	}
	t.Cleanup(func() { saveRequestFunc = saveRequest })

	code, response := postRequestAPI(t, apiRequestSecret, "/api/request",
		`{"id":"`+testRequestID+`","readTokenHash":"`+testHashedKey+`","answerTokenHash":"`+testFileHash+`","expiry":"`+expiryFor(defaultDuration)+`"}`)
	if code != http.StatusServiceUnavailable || response["status"] != "retry" {
		t.Fatalf("got %d %v, want 503 retry", code, response)
	}
}

func TestRequestIDsAreDisjointFromSecretIDs(t *testing.T) {
	restoreHandlerHooks(t)
	saveRequestFunc = func(string, SecretRequest) (string, error) {
		t.Fatal("a secret-shaped id reached request storage")
		return "", nil
	}
	t.Cleanup(func() { saveRequestFunc = saveRequest })

	_, response := postRequestAPI(t, apiRequestSecret, "/api/request",
		`{"id":"`+testStorageID+`","readTokenHash":"`+testHashedKey+`","answerTokenHash":"`+testFileHash+`"}`)
	if response["status"] != "error" {
		t.Fatalf("22-char request id -> %v, want error", response)
	}
	if isValidStorageID(testRequestID) || isValidRequestID(testStorageID) {
		t.Fatal("storage and request id shapes must not overlap")
	}

	var consumed, existed []string
	consumeMessageFromStorageFunc = func(key, _ string) (StoredMessage, int, int, string, error) {
		consumed = append(consumed, key)
		return StoredMessage{}, 0, 0, "no message", nil
	}
	secretsExistFunc = func(ids []string) (map[string]bool, error) {
		existed = ids
		return map[string]bool{}, nil
	}
	postRequestAPI(t, apiGetMessage, "/api/get", `{"id":"`+testRequestID+`","hashedKey":"`+testHashedKey+`"}`)
	postRequestAPI(t, apiSecretStatus, "/api/secretStatus", `{"ids":["`+testRequestID+`","`+testStorageID+`"]}`)
	if len(consumed) != 1 || consumed[0] != testRequestID || len(existed) != 2 {
		t.Fatalf("23-char id not accepted: consumed %v, status ids %v", consumed, existed)
	}

	reserveFileDownloadFunc = func(string, string) (FileDownloadReservation, string, error) {
		t.Fatal("a request id reached file storage")
		return FileDownloadReservation{}, "", nil
	}
	rec := httptest.NewRecorder()
	apiGetFile(rec, httptest.NewRequest(http.MethodPost, "/api/getFile", strings.NewReader(`{"id":"`+testRequestID+`","hashedKey":"`+testFileHash+`"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("apiGetFile() with a request id = %d, want %d", rec.Code, http.StatusBadRequest)
	}
}

func TestAnswerRequestKeepsRemainingTTL(t *testing.T) {
	client := startTestRedis(t)

	answerToken := strings.Repeat("b", hashedKeyHexLen)
	id := saveTestRequest(t, client, SecretRequest{
		ReadTokenHash:   sha256Hex(strings.Repeat("a", hashedKeyHexLen)),
		AnswerTokenHash: sha256Hex(answerToken),
		Duration:        60,
	})
	if err := client.Expire(getRequestKey(id), 10*time.Second).Err(); err != nil {
		t.Fatal(err)
	}

	status, expiresIn, err := answerRequestWithClient(client, id, answerToken, "answer")
	if err != nil || status != "ok" {
		t.Fatalf("answer = %q, %v, want ok", status, err)
	}
	if ttl := client.TTL(getStoreKey(id)).Val(); ttl <= 0 || ttl > 10*time.Second {
		t.Fatalf("answer ttl = %s, want within the request's remaining 10s", ttl)
	}
	if expiresIn < 1 || expiresIn > 10 {
		t.Fatalf("expiresIn = %d, want within 1..10", expiresIn)
	}
}

func useFreshStats(t *testing.T) {
	t.Helper()
	originalStats := appStats
	appStats = NewStatsManager()
	t.Cleanup(func() { appStats = originalStats })
}

func requestCount(field string) int64 {
	appStats.mu.Lock()
	defer appStats.mu.Unlock()
	return appStats.pending[counterField{requestCounter, field}]
}

func TestRequestCounterCreatedAndAnswered(t *testing.T) {
	restoreHandlerHooks(t)
	useFreshStats(t)

	status := "ok"
	saveRequestFunc = func(string, SecretRequest) (string, error) { return status, nil }
	answerRequestFunc = func(string, string, string) (string, int, error) { return status, 60, nil }
	t.Cleanup(func() {
		saveRequestFunc = saveRequest
		answerRequestFunc = answerRequest
	})

	createBody := `{"id":"` + testRequestID + `","readTokenHash":"` + testHashedKey + `","answerTokenHash":"` + testFileHash + `","expiry":"` + expiryFor(defaultDuration) + `"}`
	answerBody := `{"id":"` + testRequestID + `","answerToken":"` + testHashedKey + `","secretMessage":"x"}`

	postRequestAPI(t, apiRequestSecret, "/api/request", createBody)
	postRequestAPI(t, apiAnswerRequest, "/api/answer", answerBody)
	if requestCount("created") != 1 || requestCount("answered") != 1 {
		t.Fatalf("after success created=%d answered=%d, want 1 and 1", requestCount("created"), requestCount("answered"))
	}

	status = "exists"
	postRequestAPI(t, apiRequestSecret, "/api/request", createBody)
	status = "no message"
	postRequestAPI(t, apiAnswerRequest, "/api/answer", answerBody)
	postRequestAPI(t, apiRequestSecret, "/api/request", `not json`)
	postRequestAPI(t, apiAnswerRequest, "/api/answer", `not json`)
	if requestCount("created") != 1 || requestCount("answered") != 1 {
		t.Fatalf("after failures created=%d answered=%d, want still 1 and 1", requestCount("created"), requestCount("answered"))
	}
	if requestCount("opened") != 0 {
		t.Fatalf("opened = %d, want 0", requestCount("opened"))
	}
}

func TestRequestCounterOpenedOnlyForRequestIDReadOK(t *testing.T) {
	restoreHandlerHooks(t)
	useFreshStats(t)

	status := "ok"
	consumeMessageFromStorageFunc = func(string, string) (StoredMessage, int, int, string, error) {
		return StoredMessage{Message: "ciphertext"}, 0, 60, status, nil
	}
	read := func(id string) {
		postRequestAPI(t, apiGetMessage, "/api/get", `{"id":"`+id+`","hashedKey":"`+testHashedKey+`"}`)
	}

	read(testStorageID)
	if requestCount("opened") != 0 {
		t.Fatalf("normal secret read counted as opened: %d", requestCount("opened"))
	}

	read(testRequestID)
	if requestCount("opened") != 1 {
		t.Fatalf("opened = %d, want 1", requestCount("opened"))
	}

	for _, failure := range []string{"wrong key", "no message"} {
		status = failure
		read(testRequestID)
	}
	consumeMessageFromStorageFunc = func(string, string) (StoredMessage, int, int, string, error) {
		return StoredMessage{}, 0, 0, "", errConsumeMessageContention
	}
	read(testRequestID)
	if requestCount("opened") != 1 {
		t.Fatalf("failed reads counted: opened = %d, want 1", requestCount("opened"))
	}
}

func TestRequestCounterFlushesToItsOwnDayKey(t *testing.T) {
	client := startTestRedis(t)
	now := time.Date(2026, 11, 22, 10, 0, 0, 0, time.UTC)
	pending := pendingCounters{
		counterField{requestCounter, "created"}:  2,
		counterField{requestCounter, "answered"}: 1,
		counterField{requestCounter, "opened"}:   1,
	}
	if err := flushCountersWithClient(client, pending, now); err != nil {
		t.Fatal(err)
	}
	got := client.HGetAll("stats:request:day:20261122").Val()
	if got["created"] != "2" || got["answered"] != "1" || got["opened"] != "1" {
		t.Fatalf("request day hash = %v", got)
	}
	if client.TTL("stats:request:day:20261122").Val() <= 0 {
		t.Fatal("request day key has no expiry")
	}
}

func TestAPISecretStatusReportsPendingRequests(t *testing.T) {
	client := startTestRedis(t)
	useRedisForRequests(t, client)
	requestsPendingFunc = func(ids []string) ([]string, error) { return requestsPendingWithClient(client, ids) }
	secretsExistFunc = func(ids []string) (map[string]bool, error) {
		result := map[string]bool{}
		for _, id := range ids {
			result[id] = client.Exists(getStoreKey(id)).Val() > 0
		}
		return result, nil
	}

	answerToken := strings.Repeat("b", hashedKeyHexLen)
	id := saveTestRequest(t, client, SecretRequest{
		ReadTokenHash:   sha256Hex(strings.Repeat("a", hashedKeyHexLen)),
		AnswerTokenHash: sha256Hex(answerToken),
		Duration:        60,
	})
	body := `{"ids":["` + id + `","` + testStorageID + `"]}`

	_, waiting := postRequestAPI(t, apiSecretStatus, "/api/secretStatus", body)
	pending, _ := waiting["pending"].([]interface{})
	if len(pending) != 1 || pending[0] != id || waiting["secrets"].(map[string]interface{})[id] != false {
		t.Fatalf("waiting request: %v, want pending [%s] and secrets[%s]=false", waiting, id, id)
	}

	if status, _, err := answerRequestWithClient(client, id, answerToken, "answer"); err != nil || status != "ok" {
		t.Fatalf("answer = %q, %v, want ok", status, err)
	}
	_, answered := postRequestAPI(t, apiSecretStatus, "/api/secretStatus", body)
	if p, present := answered["pending"].([]interface{}); !present || len(p) != 0 || answered["secrets"].(map[string]interface{})[id] != true {
		t.Fatalf("answered request: %v, want empty pending and secrets[%s]=true", answered, id)
	}

	_, plain := postRequestAPI(t, apiSecretStatus, "/api/secretStatus", `{"ids":["`+testStorageID+`"]}`)
	if _, present := plain["pending"]; present {
		t.Fatalf("a response without requests must not carry pending: %v", plain)
	}
}

func TestAPIRequestSecretChecksTheLinkExpiry(t *testing.T) {
	restoreHandlerHooks(t)
	saved := 0
	saveRequestFunc = func(string, SecretRequest) (string, error) {
		saved++
		return "ok", nil
	}
	t.Cleanup(func() { saveRequestFunc = saveRequest })

	body := func(expiry string) string {
		return `{"id":"` + testRequestID + `","readTokenHash":"` + testHashedKey + `","answerTokenHash":"` + testFileHash + `","duration":3600` + expiry + `}`
	}
	_, ok := postRequestAPI(t, apiRequestSecret, "/api/request", body(`,"expiry":"`+expiryFor(3600)+`"`))
	if ok["status"] != "ok" || saved != 1 {
		t.Fatalf("valid expiry -> %v, saved %d, want ok and 1", ok, saved)
	}

	farOff := expiryFor(3600 + 10*86400)
	rec := httptest.NewRecorder()
	apiHandler(rec, httptest.NewRequest(http.MethodPost, "/api/request", strings.NewReader(body(`,"expiry":"`+farOff+`"`))))
	if rec.Body.String() != `{"status":"clock","newId":"0"}` || len(rec.Body.String()) != len(`{"status":"error","newId":"0"}`) || saved != 1 {
		t.Fatalf("far-off expiry -> %s, saved %d, want clock, an error-sized body and nothing saved", rec.Body.String(), saved)
	}

	for _, missing := range []string{"", `,"expiry":""`, `,"expiry":"A"`, `,"expiry":"A+"`, `,"expiry":"AAA"`} {
		_, response := postRequestAPI(t, apiRequestSecret, "/api/request", body(missing))
		if response["status"] != "error" || saved != 1 {
			t.Fatalf("expiry %q -> %v, saved %d, want error and nothing saved", missing, response, saved)
		}
	}
}

func TestRequestFarOffExpiryCreatesNoRequestOrMarker(t *testing.T) {
	client := startTestRedis(t)
	useRedisForRequests(t, client)

	_, response := postRequestAPI(t, apiRequestSecret, "/api/request",
		`{"id":"`+testRequestID+`","readTokenHash":"`+testHashedKey+`","answerTokenHash":"`+testFileHash+`","duration":3600,"expiry":"`+expiryFor(3600+30*86400)+`"}`)
	if response["status"] != "clock" || client.Exists(getRequestKey(testRequestID), getRequestSeenKey(testRequestID)).Val() != 0 {
		t.Fatalf("far-off expiry -> %v, want clock with no request and no marker", response)
	}
}

func TestRequestNoteRoundTripAndLifetime(t *testing.T) {
	client := startTestRedis(t)
	useRedisForRequests(t, client)
	requestsPendingFunc = func(ids []string) ([]string, error) { return requestsPendingWithClient(client, ids) }
	requestNotesFunc = func(ids []string) (map[string]string, error) { return requestNotesWithClient(client, ids) }
	t.Cleanup(func() { requestNotesFunc = requestNotes })
	secretsExistFunc = func(ids []string) (map[string]bool, error) {
		result := map[string]bool{}
		for _, id := range ids {
			result[id] = client.Exists(getStoreKey(id)).Val() > 0
		}
		return result, nil
	}

	note := strings.Repeat("A", 16) + "." + strings.Repeat("b", 40)
	answerToken := strings.Repeat("b", hashedKeyHexLen)
	create := func() map[string]interface{} {
		_, created := postRequestAPI(t, apiRequestSecret, "/api/request",
			`{"id":"`+testRequestID+`","readTokenHash":"`+sha256Hex(strings.Repeat("a", hashedKeyHexLen))+`","answerTokenHash":"`+sha256Hex(answerToken)+`","duration":3600,"expiry":"`+expiryFor(3600)+`","note":"`+note+`"}`)
		return created
	}
	if created := create(); created["status"] != "ok" {
		t.Fatalf("create with note = %v, want ok", created)
	}

	_, withNotes := postRequestAPI(t, apiSecretStatus, "/api/secretStatus", `{"ids":["`+testRequestID+`"],"notes":true}`)
	notes, _ := withNotes["notes"].(map[string]interface{})
	if notes[testRequestID] != note {
		t.Fatalf("status with notes = %v, want the stored note", withNotes)
	}
	_, without := postRequestAPI(t, apiSecretStatus, "/api/secretStatus", `{"ids":["`+testRequestID+`"]}`)
	if _, present := without["notes"]; present {
		t.Fatalf("status without notes:true must not carry notes: %v", without)
	}

	if status, _, err := answerRequestWithClient(client, testRequestID, answerToken, "answer"); err != nil || status != "ok" {
		t.Fatalf("answer = %q, %v, want ok", status, err)
	}
	_, answered := postRequestAPI(t, apiSecretStatus, "/api/secretStatus", `{"ids":["`+testRequestID+`"],"notes":true}`)
	if _, present := answered["notes"]; present {
		t.Fatalf("note survived the answer: %v", answered)
	}
}

func TestAPISecretStatusSurvivesNotesFailure(t *testing.T) {
	restoreHandlerHooks(t)
	requestsPendingFunc = func(ids []string) ([]string, error) { return ids, nil }
	requestNotesFunc = func([]string) (map[string]string, error) { return nil, errors.New("redis down") }
	secretsExistFunc = func(ids []string) (map[string]bool, error) { return map[string]bool{ids[0]: false}, nil }

	_, response := postRequestAPI(t, apiSecretStatus, "/api/secretStatus", `{"ids":["`+testRequestID+`"],"notes":true}`)
	pending, _ := response["pending"].([]interface{})
	if response["status"] != "ok" || len(pending) != 1 || response["secrets"] == nil {
		t.Fatalf("status with failing notes = %v, want ok with secrets and pending", response)
	}
	if _, present := response["notes"]; present {
		t.Fatalf("failed notes lookup must not return notes: %v", response)
	}
}

func TestRequestNoteIsDeletedOnCancel(t *testing.T) {
	client := startTestRedis(t)
	useRedisForRequests(t, client)
	requestNotesFunc = func(ids []string) (map[string]string, error) { return requestNotesWithClient(client, ids) }
	t.Cleanup(func() { requestNotesFunc = requestNotes })

	readToken := strings.Repeat("a", hashedKeyHexLen)
	saveTestRequest(t, client, SecretRequest{
		ReadTokenHash:   sha256Hex(readToken),
		AnswerTokenHash: sha256Hex(strings.Repeat("b", hashedKeyHexLen)),
		Duration:        60,
		Note:            "AAAAAAAAAAAAAAAA.bbbbbbbb",
	})
	if _, cancelled := postRequestAPI(t, apiRequestSecret, "/api/request", `{"id":"`+testRequestID+`","cancel":"`+readToken+`"}`); cancelled["status"] != "ok" {
		t.Fatalf("cancel = %v, want ok", cancelled)
	}
	notes, err := requestNotesWithClient(client, []string{testRequestID})
	if err != nil || len(notes) != 0 {
		t.Fatalf("notes after cancel = %v, %v, want none", notes, err)
	}
}

func TestAPIRequestSecretRejectsInvalidNotes(t *testing.T) {
	restoreHandlerHooks(t)
	saveRequestFunc = func(string, SecretRequest) (string, error) {
		t.Fatal("request with an invalid note reached storage")
		return "", nil
	}
	t.Cleanup(func() { saveRequestFunc = saveRequest })

	valid := strings.Repeat("A", 16) + "." + strings.Repeat("b", maxRequestNoteLen-17)
	if !isValidRequestNote(valid) {
		t.Fatal("a note of exactly the cap must be valid")
	}
	iv := strings.Repeat("A", 16)
	tag := strings.Repeat("b", 22)
	for name, note := range map[string]string{
		"too long":     valid + "b",
		"no dot":       strings.Repeat("A", 40),
		"two dots":     iv + "." + tag + "." + tag,
		"bad char":     iv + ".bb bb" + tag,
		"padding":      iv + "." + tag + "=",
		"leading":      "." + tag,
		"trailing":     iv + ".",
		"multibyte":    iv + "." + tag + "é",
		"short iv":     "AAAA." + tag,
		"long iv":      iv + "A." + tag,
		"short cipher": iv + "." + strings.Repeat("b", 21),
	} {
		_, response := postRequestAPI(t, apiRequestSecret, "/api/request",
			`{"id":"`+testRequestID+`","readTokenHash":"`+testHashedKey+`","answerTokenHash":"`+testFileHash+`","duration":3600,"expiry":"`+expiryFor(3600)+`","note":"`+note+`"}`)
		if response["status"] != "error" || response["newId"] != "0" {
			t.Fatalf("%s note -> %v, want error", name, response)
		}
	}
}

func useRedisForBurn(t *testing.T, client *redis.Client) {
	t.Helper()
	restoreHandlerHooks(t)
	useFreshStats(t)

	burnFunc = func(storeKey, burnToken string) (string, error) {
		return burnRecord(client, storeKey, burnToken)
	}
	consumeMessageFromStorageFunc = func(key, hashedKey string) (StoredMessage, int, int, string, error) {
		return consumeMessageFromStorageWithClient(client, key, hashedKey)
	}
	reserveFileDownloadFunc = func(key, hashedKey string) (FileDownloadReservation, string, error) {
		return reserveFileDownloadWithClient(client, key, hashedKey)
	}
}

var (
	testReadToken = strings.Repeat("a", hashedKeyHexLen)
	testBurnToken = strings.Repeat("b", hashedKeyHexLen)
)

func burnableMessage(views int) StoredMessage {
	return StoredMessage{Encrypted: true, Message: "ciphertext", HashedKey: v3StoredHash(testReadToken), Version: secretSchemeV3, Views: views, BurnTokenHash: sha256Hex(testBurnToken)}
}

func burnableFile(t *testing.T, client *redis.Client, views int) string {
	t.Helper()
	filePath := filepath.Join(t.TempDir(), testFileID+".enc")
	if err := os.WriteFile(filePath, []byte("encrypted file bytes"), 0o600); err != nil {
		t.Fatalf("WriteFile error: %v", err)
	}
	storeTestFile(t, client, testFileID, StoredFile{Encrypted: true, FileUri: filePath, HashedKey: v3StoredHash(testReadToken), Version: secretSchemeV3, Views: views, BurnTokenHash: sha256Hex(testBurnToken)}, time.Minute)
	return filePath
}

func burnBody(id, burnToken, kind string) string {
	return `{"id":"` + id + `","burnToken":"` + burnToken + `","kind":"` + kind + `"}`
}

func readBody(id string) string {
	return `{"id":"` + id + `","hashedKey":"` + testReadToken + `"}`
}

func burnCount(field string) int64 {
	appStats.mu.Lock()
	defer appStats.mu.Unlock()
	return appStats.pending[counterField{burnCounter, field}]
}

func postBurn(t *testing.T, body string) string {
	t.Helper()
	code, decoded := postRequestAPI(t, apiBurn, "/api/burn", body)
	status, _ := decoded["status"].(string)
	if status == "retry" && code != http.StatusServiceUnavailable {
		t.Fatalf("retry answered with code %d, want 503", code)
	}
	return status
}

func TestAPIBurnTextSingleViewThenReadFindsNothing(t *testing.T) {
	client := startTestRedis(t)
	useRedisForBurn(t, client)
	storeTestMessage(t, client, testStorageID, burnableMessage(0), time.Minute)

	if status := postBurn(t, burnBody(testStorageID, testBurnToken, "message")); status != "ok" {
		t.Fatalf("burn = %q, want ok", status)
	}
	if err := client.Get(getStoreKey(testStorageID)).Err(); err != redis.Nil {
		t.Fatalf("record still exists after burn: %v", err)
	}
	if _, read := postRequestAPI(t, apiGetMessage, "/api/get", readBody(testStorageID)); read["status"] != "no message" {
		t.Fatalf("read after burn = %v, want no message", read)
	}
	if status := postBurn(t, burnBody(testStorageID, testBurnToken, "message")); status != "no message" {
		t.Fatalf("second burn = %q, want no message", status)
	}
	if burnCount("message") != 1 || burnCount("file") != 0 {
		t.Fatalf("burn counters = %d/%d, want 1/0", burnCount("message"), burnCount("file"))
	}
}

func TestAPIBurnTextRemovesAllRemainingViews(t *testing.T) {
	client := startTestRedis(t)
	useRedisForBurn(t, client)
	storeTestMessage(t, client, testStorageID, burnableMessage(5), time.Minute)

	if status := postBurn(t, burnBody(testStorageID, testBurnToken, "message")); status != "ok" {
		t.Fatalf("burn = %q, want ok", status)
	}
	for i := 0; i < 2; i++ {
		if _, read := postRequestAPI(t, apiGetMessage, "/api/get", readBody(testStorageID)); read["status"] != "no message" {
			t.Fatalf("read %d after burn = %v, want no message", i, read)
		}
	}
}

func TestAPIBurnMultiViewMessageStillBurnableAfterARead(t *testing.T) {
	client := startTestRedis(t)
	useRedisForBurn(t, client)
	storeTestMessage(t, client, testStorageID, burnableMessage(3), time.Minute)

	if _, read := postRequestAPI(t, apiGetMessage, "/api/get", readBody(testStorageID)); read["status"] != "ok" || read["viewsLeft"] != float64(2) {
		t.Fatalf("read = %v, want ok with 2 views left", read)
	}
	if status := postBurn(t, burnBody(testStorageID, testBurnToken, "message")); status != "ok" {
		t.Fatalf("burn after a read = %q, want ok", status)
	}
}

func TestAPIBurnWrongTokensLeaveTheSecretIntact(t *testing.T) {
	client := startTestRedis(t)
	useRedisForBurn(t, client)
	storeTestMessage(t, client, testStorageID, burnableMessage(3), time.Minute)

	for name, wrong := range map[string]string{
		"another token":        strings.Repeat("e", hashedKeyHexLen),
		"the read token":       testReadToken,
		"the stored read hash": v3StoredHash(testReadToken),
		"the stored burn hash": sha256Hex(testBurnToken),
	} {
		if status := postBurn(t, burnBody(testStorageID, wrong, "message")); status != "wrong key" {
			t.Fatalf("burn with %s = %q, want wrong key", name, status)
		}
	}
	if _, read := postRequestAPI(t, apiGetMessage, "/api/get", readBody(testStorageID)); read["status"] != "ok" || read["viewsLeft"] != float64(2) {
		t.Fatalf("read after failed burns = %v, want ok with 2 views left", read)
	}
	if burnCount("message") != 0 {
		t.Fatalf("failed burns counted: %d", burnCount("message"))
	}
}

func TestAPIBurnRecordWithoutBurnHashCannotBeBurned(t *testing.T) {
	client := startTestRedis(t)
	useRedisForBurn(t, client)

	legacy := StoredMessage{Encrypted: true, Message: "ciphertext", HashedKey: testReadToken, Views: 2}
	storeTestMessage(t, client, testStorageID, legacy, time.Minute)

	for _, token := range []string{testBurnToken, testReadToken, strings.Repeat("0", hashedKeyHexLen)} {
		if status := postBurn(t, burnBody(testStorageID, token, "message")); status != "wrong key" {
			t.Fatalf("burn of a record without a burn hash = %q, want wrong key", status)
		}
	}
	if _, read := postRequestAPI(t, apiGetMessage, "/api/get", readBody(testStorageID)); read["status"] != "ok" {
		t.Fatalf("legacy record without the field no longer reads: %v", read)
	}
}

func TestAPIBurnLegacyV2RecordWithBurnHash(t *testing.T) {
	client := startTestRedis(t)
	useRedisForBurn(t, client)

	record := burnableMessage(3)
	record.HashedKey, record.Version = testReadToken, 0
	storeTestMessage(t, client, testStorageID, record, time.Minute)

	if status := postBurn(t, burnBody(testStorageID, testBurnToken, "message")); status != "ok" {
		t.Fatalf("burn = %q, want ok", status)
	}
}

func TestAPIBurnFileRemovesRecordAndBlob(t *testing.T) {
	client := startTestRedis(t)
	useRedisForBurn(t, client)
	filePath := burnableFile(t, client, 4)

	for _, wrong := range []string{strings.Repeat("f", hashedKeyHexLen), testReadToken} {
		if status := postBurn(t, burnBody(testFileID, wrong, "file")); status != "wrong key" {
			t.Fatalf("burn with wrong token = %q, want wrong key", status)
		}
	}
	if _, err := os.Stat(filePath); err != nil {
		t.Fatalf("blob lost after wrong-token burns: %v", err)
	}
	if status := postBurn(t, burnBody(testFileID, testBurnToken, "file")); status != "ok" {
		t.Fatalf("burn = %q, want ok", status)
	}
	if err := client.Get(getFileStoreKey(testFileID)).Err(); err != redis.Nil {
		t.Fatalf("file record still exists after burn: %v", err)
	}
	if _, err := os.Stat(filePath); !os.IsNotExist(err) {
		t.Fatalf("blob still on disk after burn, stat err=%v", err)
	}
	if status := postBurn(t, burnBody(testFileID, testBurnToken, "file")); status != "no message" {
		t.Fatalf("second burn = %q, want no message", status)
	}
	if burnCount("file") != 1 {
		t.Fatalf("file burn counter = %d, want 1", burnCount("file"))
	}
}

func TestAPIBurnFileStillBurnableAfterOneDownload(t *testing.T) {
	client := startTestRedis(t)
	useRedisForBurn(t, client)
	filePath := burnableFile(t, client, 3)

	reservation, status, err := reserveFileDownloadWithClient(client, testFileID, testReadToken)
	if err != nil || status != "ok" || reservation.ViewsLeft != 2 {
		t.Fatalf("reserve = %q, %v, views left %d; want ok with 2 left", status, err, reservation.ViewsLeft)
	}
	_ = reservation.File.Close()

	if burned := postBurn(t, burnBody(testFileID, testBurnToken, "file")); burned != "ok" {
		t.Fatalf("burn after a download = %q, want ok", burned)
	}
	if _, err := os.Stat(filePath); !os.IsNotExist(err) {
		t.Fatalf("blob still on disk after burn, stat err=%v", err)
	}
}

func TestAPIBurnFileLetsAnOpenDownloadFinish(t *testing.T) {
	client := startTestRedis(t)
	useRedisForBurn(t, client)
	burnableFile(t, client, 3)

	reservation, status, err := reserveFileDownloadWithClient(client, testFileID, testReadToken)
	if err != nil || status != "ok" {
		t.Fatalf("reserve = %q, %v, want ok", status, err)
	}
	defer reservation.File.Close()

	if burned := postBurn(t, burnBody(testFileID, testBurnToken, "file")); burned != "ok" {
		t.Fatalf("burn = %q, want ok", burned)
	}
	got, readErr := io.ReadAll(reservation.File)
	if readErr != nil || string(got) != "encrypted file bytes" {
		t.Fatalf("open download read %q, %v; want the full file", got, readErr)
	}
	if _, status, _ := reserveFileDownloadWithClient(client, testFileID, testReadToken); status != "no message" {
		t.Fatalf("reserve after burn = %q, want no message", status)
	}
}

func TestAPIBurnRejectsInvalidInput(t *testing.T) {
	client := startTestRedis(t)
	useRedisForBurn(t, client)
	storeTestMessage(t, client, testStorageID, burnableMessage(0), time.Minute)

	token := testBurnToken
	cases := []struct {
		name, body, want string
	}{
		{"short id", burnBody("short", token, "message"), "no message"},
		{"id with path characters", burnBody("../../etc/passwdAAAAAAA", token, "message"), "no message"},
		{"short token", burnBody(testStorageID, "abc", "message"), "wrong key"},
		{"uppercase token", burnBody(testStorageID, strings.ToUpper(token), "message"), "wrong key"},
		{"missing token", `{"id":"` + testStorageID + `","kind":"message"}`, "wrong key"},
		{"missing kind", `{"id":"` + testStorageID + `","burnToken":"` + token + `"}`, "error"},
		{"unknown kind", burnBody(testStorageID, token, "request"), "error"},
		{"kind is case sensitive", burnBody(testStorageID, token, "File"), "error"},
		{"not json", `not json`, "error"},
		{"empty body", ``, "error"},
	}
	for _, tc := range cases {
		if got := postBurn(t, tc.body); got != tc.want {
			t.Fatalf("%s: burn = %q, want %q", tc.name, got, tc.want)
		}
	}
	if err := client.Get(getStoreKey(testStorageID)).Err(); err != nil {
		t.Fatalf("secret lost to invalid burns: %v", err)
	}
	if burnCount("message") != 0 || burnCount("file") != 0 {
		t.Fatalf("invalid burns were counted")
	}
}

func TestAPIBurnRejectsOversizedBody(t *testing.T) {
	restoreHandlerHooks(t)
	useFreshStats(t)
	burnFunc = func(string, string) (string, error) {
		t.Fatal("burn ran for an oversized body")
		return "", nil
	}

	body := `{"id":"` + testStorageID + `","burnToken":"` + testBurnToken + `","kind":"message","pad":"` + strings.Repeat("x", maxLookupBodyBytes) + `"}`
	if status := postBurn(t, body); status != "error" {
		t.Fatalf("oversized burn = %q, want error", status)
	}
}

func TestAPIBurnReturnsRetryableContention(t *testing.T) {
	restoreHandlerHooks(t)
	useFreshStats(t)
	burnFunc = func(string, string) (string, error) { return "retry", errConsumeMessageContention }

	for _, kind := range []string{"message", "file"} {
		code, decoded := postRequestAPI(t, apiBurn, "/api/burn", burnBody(testStorageID, testBurnToken, kind))
		if code != http.StatusServiceUnavailable || decoded["status"] != "retry" {
			t.Fatalf("%s contention = %d %v, want 503 retry", kind, code, decoded)
		}
	}
	if burnCount("message") != 0 || burnCount("file") != 0 {
		t.Fatalf("contention was counted as a burn")
	}
}

func TestAPIBurnNeverTouchesRequests(t *testing.T) {
	client := startTestRedis(t)
	useRedisForBurn(t, client)

	answerToken := strings.Repeat("c", hashedKeyHexLen)
	saveTestRequest(t, client, SecretRequest{ReadTokenHash: sha256Hex(testReadToken), AnswerTokenHash: sha256Hex(answerToken), Duration: 3600})
	answer := burnableMessage(0)
	storeTestMessage(t, client, testRequestID, answer, time.Minute)

	for _, kind := range []string{"message", "file"} {
		if status := postBurn(t, burnBody(testRequestID, testBurnToken, kind)); status != "no message" {
			t.Fatalf("burn of a request id as %s = %q, want no message", kind, status)
		}
	}
	if err := client.Get(getRequestKey(testRequestID)).Err(); err != nil {
		t.Fatalf("pending request lost: %v", err)
	}
	if err := client.Get(getStoreKey(testRequestID)).Err(); err != nil {
		t.Fatalf("request answer lost: %v", err)
	}
}

func TestAPIBurnKindMismatchDoesNothing(t *testing.T) {
	client := startTestRedis(t)
	useRedisForBurn(t, client)
	filePath := burnableFile(t, client, 0)
	storeTestMessage(t, client, testStorageID, burnableMessage(0), time.Minute)

	if status := postBurn(t, burnBody(testStorageID, testBurnToken, "file")); status != "no message" {
		t.Fatalf("text id burned as file = %q, want no message", status)
	}
	if status := postBurn(t, burnBody(testFileID, testBurnToken, "message")); status != "no message" {
		t.Fatalf("file id burned as text = %q, want no message", status)
	}
	if err := client.Get(getStoreKey(testStorageID)).Err(); err != nil {
		t.Fatalf("text secret lost to a mismatched burn: %v", err)
	}
	if err := client.Get(getFileStoreKey(testFileID)).Err(); err != nil {
		t.Fatalf("file record lost to a mismatched burn: %v", err)
	}
	if _, err := os.Stat(filePath); err != nil {
		t.Fatalf("blob lost to a mismatched burn: %v", err)
	}
}

func TestAPIHandlerRoutesBurn(t *testing.T) {
	client := startTestRedis(t)
	useRedisForBurn(t, client)
	storeTestMessage(t, client, testStorageID, burnableMessage(0), time.Minute)

	req := httptest.NewRequest(http.MethodPost, "/api/burn", strings.NewReader(burnBody(testStorageID, testBurnToken, "message")))
	rec := httptest.NewRecorder()
	apiHandler(rec, req)

	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"status":"ok"}` {
		t.Fatalf("/api/burn via apiHandler = %d %s, want 200 ok", rec.Code, rec.Body.String())
	}
	if err := client.Get(getStoreKey(testStorageID)).Err(); err != redis.Nil {
		t.Fatalf("secret still exists after routed burn: %v", err)
	}
}

func TestAPISaveSecretStoresAndValidatesBurnTokenHash(t *testing.T) {
	restoreHandlerHooks(t)

	var stored StoredMessage
	saves := 0
	saveToStorageFunc = func(value interface{}, duration time.Duration, views int) (string, error) {
		saves++
		raw, _ := value.([]byte)
		_ = json.Unmarshal(raw, &stored)
		return "msg", nil
	}
	save := func(extra string) (int, []byte) {
		return apiSaveSecret(httptest.NewRequest(http.MethodPost, "/api/saveSecret",
			strings.NewReader(`{"secretMessage":"ciphertext","readTokenHash":"`+validReadTokenHash+`","v":3,"duration":60`+extra+`}`)))
	}

	if _, response := save(`,"burnTokenHash":"` + sha256Hex(testBurnToken) + `"`); !strings.Contains(string(response), `"status":"ok"`) || stored.BurnTokenHash != sha256Hex(testBurnToken) {
		t.Fatalf("save with burn hash = %s, stored %q", response, stored.BurnTokenHash)
	}
	stored = StoredMessage{}
	if _, response := save(``); !strings.Contains(string(response), `"status":"ok"`) || stored.BurnTokenHash != "" {
		t.Fatalf("save without burn hash = %s, stored %q", response, stored.BurnTokenHash)
	}
	saves = 0
	for _, bad := range []string{"abc", strings.ToUpper(sha256Hex("x")), sha256Hex("x") + "0"} {
		if _, response := save(`,"burnTokenHash":"` + bad + `"`); !strings.Contains(string(response), `"status":"error"`) {
			t.Fatalf("save with burn hash %q = %s, want error", bad, response)
		}
	}
	if saves != 0 {
		t.Fatalf("invalid burn hashes were stored: %d saves", saves)
	}
}

func multipartFileRequest(t *testing.T, fields map[string]string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, _ := writer.CreateFormFile("file", "secret.enc")
	_, _ = part.Write([]byte("encrypted file bytes"))
	for name, value := range fields {
		_ = writer.WriteField(name, value)
	}
	_ = writer.Close()
	req := httptest.NewRequest(http.MethodPost, "/api/saveFile", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	return req
}

func TestAPISaveSecretFileStoresAndValidatesBurnTokenHash(t *testing.T) {
	restoreHandlerHooks(t)
	originalDir := fileStorageDir
	fileStorageDir = t.TempDir()
	t.Cleanup(func() { fileStorageDir = originalDir })

	var record StoredFile
	records := 0
	setFileRecordFunc = func(storeKey string, value interface{}, duration time.Duration) (bool, error) {
		records++
		raw, _ := value.([]byte)
		_ = json.Unmarshal(raw, &record)
		return true, nil
	}
	base := func(burn string) map[string]string {
		fields := map[string]string{"readTokenHash": validReadTokenHash, "v": "3", "duration": "120"}
		if burn != "" {
			fields["burnTokenHash"] = burn
		}
		return fields
	}

	if _, response := apiSaveSecretFile(multipartFileRequest(t, base(sha256Hex(testBurnToken)))); !strings.Contains(string(response), `"status":"ok"`) || record.BurnTokenHash != sha256Hex(testBurnToken) {
		t.Fatalf("file save with burn hash = %s, stored %q", response, record.BurnTokenHash)
	}
	records = 0
	if _, response := apiSaveSecretFile(multipartFileRequest(t, base("not-a-hash"))); !strings.Contains(string(response), `"status":"error"`) || records != 0 {
		t.Fatalf("file save with invalid burn hash = %s, %d records", response, records)
	}
}

func TestAPISaveFileChunkedCarriesTheBurnTokenHash(t *testing.T) {
	client := useChunkedUploadStorage(t)
	useRedisForBurn(t, client)
	setFileRecordFunc = func(storeKey string, value interface{}, ttl time.Duration) (bool, error) {
		return client.SetNX(getFileStoreKey(storeKey), value, ttl).Result()
	}

	burnHash := sha256Hex(testBurnToken)
	fields := func(burn string) map[string]string {
		f := map[string]string{"readTokenHash": v3StoredHash(testReadToken), "v": "3", "duration": "120", "views": "2"}
		if burn != "" {
			f["burnTokenHash"] = burn
		}
		return f
	}
	bodies := chunkBodies(fileChunkBytes, 10)

	if code, _ := apiSaveFileChunk(chunkRequestWithFields(testUploadID, 0, 2, fields("nothex"), bodies[0])); code != http.StatusBadRequest {
		t.Fatalf("invalid burn hash on a slice = %d, want 400", code)
	}
	if code, _ := apiSaveFileChunk(chunkRequestWithFields(testUploadID, 0, 2, fields(burnHash), bodies[0])); code != http.StatusOK {
		t.Fatalf("first slice = %d, want 200", code)
	}
	if code, _ := apiSaveFileChunk(chunkRequestWithFields(testUploadID, 1, 2, fields(strings.Repeat("1", hashedKeyHexLen)), bodies[1])); code != http.StatusBadRequest {
		t.Fatalf("slice with a different burn hash = %d, want 400", code)
	}
	if code, _ := apiSaveFileChunk(chunkRequestWithFields(testUploadID, 1, 2, fields(""), bodies[1])); code != http.StatusBadRequest {
		t.Fatalf("slice without the burn hash = %d, want 400", code)
	}
	code, raw := apiSaveFileChunk(chunkRequestWithFields(testUploadID, 1, 2, fields(burnHash), bodies[1]))
	var done struct {
		NewId string `json:"newId"`
	}
	_ = json.Unmarshal(raw, &done)
	if code != http.StatusOK || done.NewId == "" {
		t.Fatalf("last slice = %d %s, want the new id", code, raw)
	}

	var record StoredFile
	value, err := client.Get(getFileStoreKey(done.NewId)).Result()
	if err != nil || json.Unmarshal([]byte(value), &record) != nil || record.BurnTokenHash != burnHash {
		t.Fatalf("published record = %s, %v; want it to carry the burn hash", value, err)
	}
	if code, _ := apiSaveFileChunk(chunkRequestWithFields(testUploadID, 1, 2, fields(burnHash), bodies[1])); code != http.StatusOK {
		t.Fatalf("resend after publication = %d, want 200", code)
	}

	if status := postBurn(t, burnBody(done.NewId, testBurnToken, "file")); status != "ok" {
		t.Fatalf("burn of the chunked file = %q, want ok", status)
	}
	if _, err := os.Stat(filepath.Join(fileStorageDir, done.NewId+".enc")); !os.IsNotExist(err) {
		t.Fatalf("blob still on disk, stat err=%v", err)
	}
}

// --- client-chosen ids (short links) ------------------------------------------

const clientIDTail = "ABCDEFGHIJKLMNOPQRSTUV"

func clientIDFor(duration int, tail string) string {
	return expiryFor(duration) + tail
}

func useRedisForClientIDs(t *testing.T, client *redis.Client) {
	t.Helper()
	useRedisForBurn(t, client)

	fileUploadRedisFunc = func() *redis.Client { return client }
	claimClientIDFunc = func(_ *redis.Client, id, storeKey string, value []byte, ttl time.Duration) (string, error) {
		return claimClientIDWithClient(client, id, storeKey, value, ttl)
	}
	t.Cleanup(func() { fileUploadRedisFunc = getRedisClient })
}

func saveSecretWithID(t *testing.T, id string, extra string) map[string]interface{} {
	t.Helper()
	body := `{"id":"` + id + `","secretMessage":"ciphertext","readTokenHash":"` + testHashedKey + `","v":4,"duration":3600` + extra + `}`
	_, response := postRequestAPI(t, apiSaveSecret, "/api/saveSecret", body)
	return response
}

func TestSaveSecretWithClientIDStoresV3RecordAndSeenMarker(t *testing.T) {
	client := startTestRedis(t)
	useRedisForClientIDs(t, client)
	counted := 0
	incrementStoredSecretCountersFunc = func(int, time.Time) error {
		counted++
		return nil
	}
	id := clientIDFor(3600, clientIDTail)

	response := saveSecretWithID(t, id, `,"views":3,"burnTokenHash":"`+sha256Hex(testBurnToken)+`"`)
	if response["status"] != "ok" || response["newId"] != id {
		t.Fatalf("save = %v, want ok with newId %s", response, id)
	}
	if counted != 1 {
		t.Fatalf("stored-secret counters incremented %d times, want 1", counted)
	}

	raw, err := client.Get(getStoreKey(id)).Result()
	if err != nil {
		t.Fatalf("record missing: %v", err)
	}
	var stored StoredMessage
	_ = json.Unmarshal([]byte(raw), &stored)
	if stored.Version != secretSchemeV3 || stored.HashedKey != testHashedKey || stored.Views != 3 || stored.BurnTokenHash != sha256Hex(testBurnToken) {
		t.Fatalf("stored record = %#v, want a v3 record with 3 views and the burn hash", stored)
	}
	if ttl := client.TTL(getStoreKey(id)).Val(); ttl < 3500*time.Second || ttl > 3600*time.Second {
		t.Fatalf("record TTL = %s, want the 3600s duration", ttl)
	}
	seenTTL := client.TTL(getSecretSeenKey(id)).Val()
	if want := 3600*time.Second + secretIDReuseBlock; seenTTL < want-10*time.Second || seenTTL > want {
		t.Fatalf("secretSeen TTL = %s, want duration + 2 days (%s)", seenTTL, want)
	}
}

func TestSaveSecretWithClientIDStaysReadableByTheOldReadRequest(t *testing.T) {
	client := startTestRedis(t)
	useRedisForClientIDs(t, client)
	id := clientIDFor(3600, clientIDTail)
	readToken := strings.Repeat("c", hashedKeyHexLen)

	body := `{"id":"` + id + `","secretMessage":"ciphertext","readTokenHash":"` + v3StoredHash(readToken) + `","v":4,"duration":3600}`
	if _, response := postRequestAPI(t, apiSaveSecret, "/api/saveSecret", body); response["status"] != "ok" {
		t.Fatalf("save = %v", response)
	}

	_, wrong := postRequestAPI(t, apiGetMessage, "/api/get", `{"id":"`+id+`","hashedKey":"`+testHashedKey+`"}`)
	if wrong["status"] != "wrong key" {
		t.Fatalf("read with another token = %v, want wrong key", wrong)
	}
	_, read := postRequestAPI(t, apiGetMessage, "/api/get", readBody2(id, readToken))
	if read["status"] != "ok" || read["cryptedMessage"] != "ciphertext" {
		t.Fatalf("read = %v, want the ciphertext", read)
	}
	_, again := postRequestAPI(t, apiGetMessage, "/api/get", readBody2(id, readToken))
	if again["status"] != "no message" {
		t.Fatalf("second read = %v, want no message", again)
	}
}

func readBody2(id, readToken string) string {
	return `{"id":"` + id + `","hashedKey":"` + readToken + `"}`
}

func TestClientIDCannotBeSavedAgainWhileLiveOrAfterReadBurnOrExpiry(t *testing.T) {
	client := startTestRedis(t)
	useRedisForClientIDs(t, client)
	counted := 0
	incrementStoredSecretCountersFunc = func(int, time.Time) error {
		counted++
		return nil
	}
	const exists = "exists"

	live := clientIDFor(3600, clientIDTail)
	saveSecretWithID(t, live, `,"burnTokenHash":"`+sha256Hex(testBurnToken)+`"`)
	if response := saveSecretWithID(t, live, ""); response["status"] != exists || response["newId"] != "0" {
		t.Fatalf("save while live = %v, want exists", response)
	}

	if status := postBurn(t, burnBody(live, testBurnToken, "message")); status != "ok" {
		t.Fatalf("burn = %q, want ok", status)
	}
	if response := saveSecretWithID(t, live, ""); response["status"] != exists {
		t.Fatalf("save after burn = %v, want exists", response)
	}

	read := clientIDFor(3600, "BBBBBBBBBBBBBBBBBBBBBB")
	body := `{"id":"` + read + `","secretMessage":"ciphertext","readTokenHash":"` + v3StoredHash(testReadToken) + `","v":4,"duration":3600}`
	postRequestAPI(t, apiSaveSecret, "/api/saveSecret", body)
	if _, response := postRequestAPI(t, apiGetMessage, "/api/get", readBody2(read, testReadToken)); response["status"] != "ok" {
		t.Fatalf("read = %v", response)
	}
	if response := saveSecretWithID(t, read, ""); response["status"] != exists {
		t.Fatalf("save after read = %v, want exists", response)
	}

	expired := clientIDFor(3600, "CCCCCCCCCCCCCCCCCCCCCC")
	saveSecretWithID(t, expired, "")
	client.Del(getStoreKey(expired))
	if response := saveSecretWithID(t, expired, ""); response["status"] != exists {
		t.Fatalf("save after expiry = %v, want exists", response)
	}

	if counted != 3 {
		t.Fatalf("counters incremented %d times, want 3: refused saves must not count", counted)
	}
	if client.Exists(getSecretSeenKey(live), getSecretSeenKey(read), getSecretSeenKey(expired)).Val() != 3 {
		t.Fatal("secretSeen must survive burn, read and expiry")
	}
}

func TestClientIDClockCheckStoresNothing(t *testing.T) {
	client := startTestRedis(t)
	useRedisForClientIDs(t, client)

	farOff := clientIDFor(3600+10*86400, clientIDTail)
	rec := httptest.NewRecorder()
	apiHandler(rec, httptest.NewRequest(http.MethodPost, "/api/saveSecret", strings.NewReader(
		`{"id":"`+farOff+`","secretMessage":"ciphertext","readTokenHash":"`+testHashedKey+`","v":4,"duration":3600}`)))
	if rec.Body.String() != `{"status":"clock","newId":"0"}` {
		t.Fatalf("far-off marker -> %s, want clock", rec.Body.String())
	}

	past := clientIDFor(-5*86400, clientIDTail)
	if response := saveSecretWithID(t, past, ""); response["status"] != "clock" {
		t.Fatalf("past marker = %v, want clock", response)
	}
	if client.Exists(getStoreKey(farOff), getSecretSeenKey(farOff), getStoreKey(past), getSecretSeenKey(past)).Val() != 0 {
		t.Fatal("a clock refusal must store neither the record nor the seen marker")
	}

	clamped := clientIDFor(maxDuration, "DDDDDDDDDDDDDDDDDDDDDD")
	body := `{"id":"` + clamped + `","secretMessage":"ciphertext","readTokenHash":"` + testHashedKey + `","v":4,"duration":99999999}`
	if _, response := postRequestAPI(t, apiSaveSecret, "/api/saveSecret", body); response["status"] != "clock" {
		t.Fatalf("an over-long duration is clamped to 1 day, so a 30-day marker is %v, want clock", response)
	}
}

func TestClientIDSaveRejectsBadShapesAndVersions(t *testing.T) {
	client := startTestRedis(t)
	useRedisForClientIDs(t, client)
	marker := expiryFor(3600)

	for name, body := range map[string]string{
		"short id":           `{"id":"` + marker + clientIDTail[:21] + `","secretMessage":"c","readTokenHash":"` + testHashedKey + `","v":4,"duration":3600}`,
		"long id":            `{"id":"` + marker + clientIDTail + `A","secretMessage":"c","readTokenHash":"` + testHashedKey + `","v":4,"duration":3600}`,
		"bad marker":         `{"id":"A_` + clientIDTail + `","secretMessage":"c","readTokenHash":"` + testHashedKey + `","v":4,"duration":3600}`,
		"foreign character":  `{"id":"` + marker + clientIDTail[:21] + `!","secretMessage":"c","readTokenHash":"` + testHashedKey + `","v":4,"duration":3600}`,
		"id with v3":         `{"id":"` + marker + clientIDTail + `","secretMessage":"c","readTokenHash":"` + testHashedKey + `","v":3,"duration":3600}`,
		"id without version": `{"id":"` + marker + clientIDTail + `","secretMessage":"c","readTokenHash":"` + testHashedKey + `","duration":3600}`,
		"v4 without id":      `{"secretMessage":"c","readTokenHash":"` + testHashedKey + `","v":4,"duration":3600}`,
		"legacy key":         `{"id":"` + marker + clientIDTail + `","secretMessage":"c","hashedKey":"` + testHashedKey + `","v":4,"duration":3600}`,
		"bad hash":           `{"id":"` + marker + clientIDTail + `","secretMessage":"c","readTokenHash":"nope","v":4,"duration":3600}`,
		"empty message":      `{"id":"` + marker + clientIDTail + `","secretMessage":"","readTokenHash":"` + testHashedKey + `","v":4,"duration":3600}`,
	} {
		rec := httptest.NewRecorder()
		apiHandler(rec, httptest.NewRequest(http.MethodPost, "/api/saveSecret", strings.NewReader(body)))
		if rec.Body.String() != `{"status":"error","newId":"0"}` {
			t.Errorf("%s -> %s, want error", name, rec.Body.String())
		}
	}
	if keys := client.Keys("*").Val(); len(keys) != 0 {
		t.Fatalf("rejected saves left keys behind: %v", keys)
	}
}

func TestSaveSecretWithoutIDIsUnchanged(t *testing.T) {
	restoreHandlerHooks(t)
	claimClientIDFunc = func(*redis.Client, string, string, []byte, time.Duration) (string, error) {
		t.Fatal("a save without id must not claim a client id")
		return "", nil
	}
	saveToStorageFunc = func(value interface{}, duration time.Duration, views int) (string, error) {
		return testStorageID, nil
	}

	_, response := postRequestAPI(t, apiSaveSecret, "/api/saveSecret",
		`{"secretMessage":"ciphertext","readTokenHash":"`+testHashedKey+`","v":3,"duration":60}`)
	if response["status"] != "ok" || response["newId"] != testStorageID {
		t.Fatalf("save without id = %v, want the server-made id", response)
	}
}

func TestClientIDSaveRetriesOnContention(t *testing.T) {
	restoreHandlerHooks(t)
	claimClientIDFunc = func(*redis.Client, string, string, []byte, time.Duration) (string, error) {
		return "error", errConsumeMessageContention
	}

	code, response := postRequestAPI(t, apiSaveSecret, "/api/saveSecret",
		`{"id":"`+clientIDFor(3600, clientIDTail)+`","secretMessage":"c","readTokenHash":"`+testHashedKey+`","v":4,"duration":3600}`)
	if code != http.StatusServiceUnavailable || response["status"] != "retry" {
		t.Fatalf("contention -> %d %v, want 503 retry", code, response)
	}
}

func TestClientIDConcurrentSavesStoreOne(t *testing.T) {
	client := startTestRedis(t)
	useRedisForClientIDs(t, client)
	id := clientIDFor(3600, clientIDTail)

	var wg sync.WaitGroup
	var ok, exists atomic.Int32
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			switch status, _ := claimClientIDWithClient(client, id, getStoreKey(id), []byte(`{}`), time.Minute); status {
			case "ok":
				ok.Add(1)
			case "exists":
				exists.Add(1)
			}
		}()
	}
	wg.Wait()
	if ok.Load() != 1 || exists.Load() != 7 {
		t.Fatalf("ok %d, exists %d, want 1 and 7", ok.Load(), exists.Load())
	}
}

func singleFileRequest(fields map[string]string, body []byte) *http.Request {
	var form bytes.Buffer
	writer := multipart.NewWriter(&form)
	for name, value := range fields {
		_ = writer.WriteField(name, value)
	}
	part, _ := writer.CreateFormFile("file", "encrypted.bin")
	_, _ = part.Write(body)
	_ = writer.Close()

	req := httptest.NewRequest(http.MethodPost, "/api/saveFile", &form)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	return req
}

func clientFileFields(id string) map[string]string {
	return map[string]string{"id": id, "readTokenHash": v3StoredHash(testReadToken), "v": "4", "duration": "3600"}
}

func TestSaveFileWithClientIDSingleRequest(t *testing.T) {
	client := startTestRedis(t)
	useRedisForClientIDs(t, client)
	originalDir := fileStorageDir
	fileStorageDir = t.TempDir()
	t.Cleanup(func() { fileStorageDir = originalDir })
	counted := 0
	incrementStoredFileCountersFunc = func(int, time.Time) error {
		counted++
		return nil
	}
	id := clientIDFor(3600, clientIDTail)
	blobPath := filepath.Join(fileStorageDir, id+".enc")

	fields := clientFileFields(id)
	fields["views"] = "2"
	code, response := apiSaveSecretFile(singleFileRequest(fields, []byte("encrypted file bytes")))
	if code != http.StatusOK || string(response) != `{"status":"ok","newId":"`+id+`"}` {
		t.Fatalf("save = %d %s, want ok with the client id", code, response)
	}
	if counted != 1 {
		t.Fatalf("file counters incremented %d times, want 1", counted)
	}
	if stored, _ := os.ReadFile(blobPath); string(stored) != "encrypted file bytes" {
		t.Fatalf("blob at %s = %q", blobPath, stored)
	}
	var record StoredFile
	raw, _ := client.Get(getFileStoreKey(id)).Result()
	_ = json.Unmarshal([]byte(raw), &record)
	if record.FileUri != blobPath || record.Version != secretSchemeV3 || record.HashedKey != v3StoredHash(testReadToken) || record.Views != 2 {
		t.Fatalf("record = %#v", record)
	}
	if client.Exists(getSecretSeenKey(id)).Val() != 1 {
		t.Fatal("secretSeen missing")
	}

	_, again := apiSaveSecretFile(singleFileRequest(clientFileFields(id), []byte("someone else")))
	if string(again) != `{"status":"exists","newId":"0"}` {
		t.Fatalf("second save of a live id = %s, want exists", again)
	}
	if stored, _ := os.ReadFile(blobPath); string(stored) != "encrypted file bytes" {
		t.Fatalf("a refused save changed the live blob: %q", stored)
	}

	for i := 0; i < 2; i++ {
		reservation, status, err := reserveFileDownloadWithClient(client, id, testReadToken)
		if err != nil || status != "ok" {
			t.Fatalf("download %d = %q, %v", i, status, err)
		}
		reservation.File.Close()
	}
	_ = os.Remove(blobPath)
	_, revived := apiSaveSecretFile(singleFileRequest(clientFileFields(id), []byte("revived")))
	if string(revived) != `{"status":"exists","newId":"0"}` {
		t.Fatalf("save after the last download = %s, want exists", revived)
	}
	if _, err := os.Stat(blobPath); !os.IsNotExist(err) {
		t.Fatalf("a refused save left a blob behind: %v", err)
	}
}

func TestSaveFileWithClientIDClockAndShape(t *testing.T) {
	client := startTestRedis(t)
	useRedisForClientIDs(t, client)
	originalDir := fileStorageDir
	fileStorageDir = t.TempDir()
	t.Cleanup(func() { fileStorageDir = originalDir })

	farOff := clientIDFor(3600+10*86400, clientIDTail)
	if _, response := apiSaveSecretFile(singleFileRequest(clientFileFields(farOff), []byte("x"))); string(response) != `{"status":"clock","newId":"0"}` {
		t.Fatalf("far-off marker = %s, want clock", response)
	}
	bad := clientFileFields(clientIDFor(3600, clientIDTail[:20]))
	if _, response := apiSaveSecretFile(singleFileRequest(bad, []byte("x"))); string(response) != `{"status":"error","newId":"0"}` {
		t.Fatalf("short id = %s, want error", response)
	}
	oldVersion := clientFileFields(clientIDFor(3600, clientIDTail))
	oldVersion["v"] = "3"
	if _, response := apiSaveSecretFile(singleFileRequest(oldVersion, []byte("x"))); string(response) != `{"status":"error","newId":"0"}` {
		t.Fatalf("id with v3 = %s, want error", response)
	}
	if entries, _ := os.ReadDir(fileStorageDir); len(entries) != 0 || len(client.Keys("*").Val()) != 0 {
		t.Fatalf("refused saves left %d blobs and keys %v", len(entries), client.Keys("*").Val())
	}
}

func TestClientIDIsSharedBetweenTextAndFiles(t *testing.T) {
	client := startTestRedis(t)
	useRedisForClientIDs(t, client)
	originalDir := fileStorageDir
	fileStorageDir = t.TempDir()
	t.Cleanup(func() { fileStorageDir = originalDir })

	textFirst := clientIDFor(3600, clientIDTail)
	saveSecretWithID(t, textFirst, "")
	_, response := apiSaveSecretFile(singleFileRequest(clientFileFields(textFirst), []byte("file")))
	if string(response) != `{"status":"exists","newId":"0"}` {
		t.Fatalf("file over a live text id = %s, want exists", response)
	}
	if entries, _ := os.ReadDir(fileStorageDir); len(entries) != 0 {
		t.Fatalf("the refused file left %d blobs", len(entries))
	}

	fileFirst := clientIDFor(3600, "EEEEEEEEEEEEEEEEEEEEEE")
	if _, response := apiSaveSecretFile(singleFileRequest(clientFileFields(fileFirst), []byte("file"))); !strings.Contains(string(response), `"ok"`) {
		t.Fatalf("file save = %s", response)
	}
	if response := saveSecretWithID(t, fileFirst, ""); response["status"] != "exists" {
		t.Fatalf("text over a live file id = %v, want exists", response)
	}
}

func TestReadEndpointsAcceptClientIDs(t *testing.T) {
	client := startTestRedis(t)
	useRedisForClientIDs(t, client)
	id := clientIDFor(3600, clientIDTail)
	filePath := filepath.Join(t.TempDir(), id+".enc")
	if err := os.WriteFile(filePath, []byte("blob"), 0o600); err != nil {
		t.Fatal(err)
	}
	storeTestFile(t, client, id, StoredFile{Encrypted: true, FileUri: filePath, HashedKey: v3StoredHash(testReadToken), Version: secretSchemeV3, BurnTokenHash: sha256Hex(testBurnToken)}, time.Minute)

	secretsExistFunc = func(ids []string) (map[string]bool, error) {
		live := map[string]bool{}
		for _, id := range ids {
			live[id] = client.Exists(getStoreKey(id), getFileStoreKey(id)).Val() > 0
		}
		return live, nil
	}
	_, status := postRequestAPI(t, apiSecretStatus, "/api/secretStatus", `{"ids":["`+id+`"]}`)
	if status["secrets"].(map[string]interface{})[id] != true {
		t.Fatalf("secretStatus = %v, want the client id reported live", status)
	}

	rec := httptest.NewRecorder()
	apiGetFile(rec, httptest.NewRequest(http.MethodPost, "/api/getFile", strings.NewReader(readBody(id))))
	if rec.Code != http.StatusOK || rec.Body.String() != "blob" {
		t.Fatalf("getFile = %d %q, want the blob", rec.Code, rec.Body.String())
	}

	burnable := clientIDFor(3600, "FFFFFFFFFFFFFFFFFFFFFF")
	storeTestMessage(t, client, burnable, burnableMessage(0), time.Minute)
	if got := postBurn(t, burnBody(burnable, testBurnToken, "message")); got != "ok" {
		t.Fatalf("burn = %q, want ok", got)
	}
	if _, response := postRequestAPI(t, apiGetMessage, "/api/get", readBody(burnable)); response["status"] != "no message" {
		t.Fatalf("read after burn = %v, want no message", response)
	}

	_, malformed := postRequestAPI(t, apiGetMessage, "/api/get", readBody("A_"+clientIDTail))
	if malformed["status"] != "no message" {
		t.Fatalf("24 characters with a malformed marker = %v, want no message", malformed)
	}
}

func chunkFieldsWithID(id string) map[string]string {
	return map[string]string{"id": id, "readTokenHash": testFileHash, "v": "4", "duration": "3600"}
}

func TestChunkedUploadWithClientID(t *testing.T) {
	client := useChunkedUploadStorage(t)
	counted := 0
	incrementStoredFileCountersFunc = func(int, time.Time) error {
		counted++
		return nil
	}
	id := clientIDFor(3600, clientIDTail)
	bodies := chunkBodies(fileChunkBytes, 77)
	send := func(index int) (int, string) {
		code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, index, 2, chunkFieldsWithID(id), bodies[index]))
		return code, string(response)
	}

	if code, response := send(0); code != http.StatusOK || response != `{"status":"ok"}` {
		t.Fatalf("slice 0 = %d %s", code, response)
	}
	if client.Exists(getFileStoreKey(id), getSecretSeenKey(id)).Val() != 0 {
		t.Fatal("the record and seen marker must wait for the last slice")
	}
	if code, response := send(0); code != http.StatusOK || response != `{"status":"ok"}` {
		t.Fatalf("a resend of slice 0 = %d %s", code, response)
	}
	if code, response := send(1); code != http.StatusOK || response != `{"status":"ok","newId":"`+id+`"}` {
		t.Fatalf("last slice = %d %s, want newId = the client id", code, response)
	}
	if code, response := send(1); code != http.StatusOK || response != `{"status":"ok","newId":"`+id+`"}` {
		t.Fatalf("a straggler after publication = %d %s, want the same answer", code, response)
	}
	if counted != 1 {
		t.Fatalf("file counters incremented %d times, want 1", counted)
	}
	blob := filepath.Join(fileStorageDir, id+".enc")
	if stored, _ := os.ReadFile(blob); !bytes.Equal(stored, bytes.Join(bodies, nil)) {
		t.Fatalf("blob is %d bytes, want the chunks in order", len(stored))
	}
	var record StoredFile
	raw, _ := client.Get(getFileStoreKey(id)).Result()
	_ = json.Unmarshal([]byte(raw), &record)
	if record.FileUri != blob || record.Version != secretSchemeV3 || record.HashedKey != testFileHash {
		t.Fatalf("record = %#v", record)
	}
	if ttl := client.TTL(getSecretSeenKey(id)).Val(); ttl < 3600*time.Second+secretIDReuseBlock-10*time.Second {
		t.Fatalf("secretSeen TTL = %s, want duration + 2 days", ttl)
	}

	otherID := clientIDFor(3600, "GGGGGGGGGGGGGGGGGGGGGG")
	if code, _ := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 1, 2, chunkFieldsWithID(otherID), bodies[1])); code != http.StatusBadRequest {
		t.Fatalf("the same upload with another id answered %d, want 400", code)
	}
}

func TestChunkedUploadWithClientIDFailsFast(t *testing.T) {
	client := useChunkedUploadStorage(t)
	id := clientIDFor(3600, clientIDTail)
	send := func(uploadID, id string) (int, string) {
		code, response := apiSaveSecretFile(chunkRequestWithFields(uploadID, 0, 1, chunkFieldsWithID(id), []byte("data")))
		return code, string(response)
	}

	client.Set(getSecretSeenKey(id), "1", time.Minute)
	if code, response := send(testUploadID, id); code != http.StatusOK || response != `{"status":"exists"}` {
		t.Fatalf("taken id = %d %s, want 200 exists", code, response)
	}
	if entries, _ := os.ReadDir(fileStorageDir); len(entries) != 0 {
		t.Fatalf("a refused upload reserved %d blobs", len(entries))
	}
	if client.Exists(getFileUploadKey(testUploadID)).Val() != 0 {
		t.Fatal("a refused upload left an upload record")
	}

	farOff := clientIDFor(3600+10*86400, "HHHHHHHHHHHHHHHHHHHHHH")
	if code, response := send("upload2CCCCCCCCCCCCCCC", farOff); code != http.StatusOK || response != `{"status":"clock"}` {
		t.Fatalf("far-off marker = %d %s, want 200 clock", code, response)
	}

	bad := clientIDFor(3600, "II")
	if code, response := send("upload3CCCCCCCCCCCCCCC", bad); code != http.StatusBadRequest || response != `{"status":"error"}` {
		t.Fatalf("bad shape = %d %s, want 400 error", code, response)
	}
}

func TestChunkedUploadWithClientIDRefusesABlobThatIsAlreadyThere(t *testing.T) {
	useChunkedUploadStorage(t)
	id := clientIDFor(3600, clientIDTail)
	blob := filepath.Join(fileStorageDir, id+".enc")
	if err := os.WriteFile(blob, []byte("another upload's bytes"), 0o600); err != nil {
		t.Fatal(err)
	}

	code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 1, chunkFieldsWithID(id), []byte("data")))
	if code != http.StatusOK || string(response) != `{"status":"exists"}` {
		t.Fatalf("blob already there = %d %s, want exists", code, response)
	}
	if stored, _ := os.ReadFile(blob); string(stored) != "another upload's bytes" {
		t.Fatalf("the existing blob was touched: %q", stored)
	}
}

func TestChunkedUploadWithClientIDLosesTheClaimAtCompletion(t *testing.T) {
	client := useChunkedUploadStorage(t)
	id := clientIDFor(3600, clientIDTail)
	bodies := chunkBodies(fileChunkBytes, 5)
	fields := chunkFieldsWithID(id)

	if code, _ := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 2, fields, bodies[0])); code != http.StatusOK {
		t.Fatalf("slice 0 answered %d", code)
	}
	client.Set(getStoreKey(id), "{}", time.Minute)

	code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 1, 2, fields, bodies[1]))
	if code != http.StatusOK || string(response) != `{"status":"exists"}` {
		t.Fatalf("completion against a taken id = %d %s, want exists", code, response)
	}
	if client.Exists(getFileStoreKey(id), getSecretSeenKey(id)).Val() != 0 {
		t.Fatal("a lost claim wrote a file record or a seen marker")
	}
	if _, err := os.Stat(filepath.Join(fileStorageDir, id+".enc")); !os.IsNotExist(err) {
		t.Fatalf("a lost claim left its blob behind: %v", err)
	}
}

func TestChunkedUploadWithClientIDResendAfterLostClaimAnswersExists(t *testing.T) {
	client := useChunkedUploadStorage(t)
	id := clientIDFor(3600, clientIDTail)
	bodies := chunkBodies(fileChunkBytes, 5)
	fields := chunkFieldsWithID(id)

	apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 2, fields, bodies[0]))
	client.Set(getStoreKey(id), "{}", time.Minute)
	if code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 1, 2, fields, bodies[1])); code != http.StatusOK || string(response) != `{"status":"exists"}` {
		t.Fatalf("completion against a taken id = %d %s, want exists", code, response)
	}
	if client.Exists(getFileUploadKey(testUploadID), getFileUploadHashesKey(testUploadID)).Val() != 0 {
		t.Fatal("a lost claim left the upload record behind")
	}

	for index := range bodies {
		if code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, index, 2, fields, bodies[index])); code != http.StatusOK || string(response) != `{"status":"exists"}` {
			t.Fatalf("resend of slice %d = %d %s, want 200 exists", index, code, response)
		}
	}
	if entries, _ := os.ReadDir(fileStorageDir); len(entries) != 0 {
		t.Fatalf("a resend after a lost claim reserved %d blobs", len(entries))
	}
}

func TestChunkedUploadWithClientIDChecksTheClockAtCompletion(t *testing.T) {
	client := useChunkedUploadStorage(t)
	id := clientIDFor(3600, clientIDTail)
	bodies := chunkBodies(fileChunkBytes, 5)
	fields := chunkFieldsWithID(id)

	if code, _ := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 2, fields, bodies[0])); code != http.StatusOK {
		t.Fatalf("slice 0 answered %d", code)
	}
	chunkClockFunc = func() time.Time { return time.Now().Add(3 * 24 * time.Hour) }

	code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 1, 2, fields, bodies[1]))
	if code != http.StatusOK || string(response) != `{"status":"clock"}` {
		t.Fatalf("completion with a stale marker = %d %s, want 200 clock without newId", code, response)
	}
	if client.Exists(getFileStoreKey(id), getSecretSeenKey(id), getFileUploadKey(testUploadID)).Val() != 0 {
		t.Fatal("a clock refusal at completion left a record, a seen marker or an upload record")
	}
	if entries, _ := os.ReadDir(fileStorageDir); len(entries) != 0 {
		t.Fatalf("a clock refusal at completion left %d blobs", len(entries))
	}
}

func TestChunkedUploadWithClientIDAdoptsAnInterruptedCompletion(t *testing.T) {
	client := useChunkedUploadStorage(t)
	id := clientIDFor(3600, clientIDTail)
	fields := chunkFieldsWithID(id)
	publishFileUploadFunc = func(*redis.Client, string, FileUploadRecord) error {
		return errors.New("redis went away")
	}

	if code, _ := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 1, fields, []byte("data"))); code != http.StatusInternalServerError {
		t.Fatalf("interrupted completion answered %d, want 500", code)
	}
	if client.Exists(getFileStoreKey(id), getSecretSeenKey(id)).Val() != 2 {
		t.Fatal("the record and the seen marker must be written together before publication")
	}

	publishFileUploadFunc = publishFileUpload
	code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 1, fields, []byte("data")))
	if code != http.StatusOK || string(response) != `{"status":"ok","newId":"`+id+`"}` {
		t.Fatalf("resend after the interruption = %d %s, want the record adopted", code, response)
	}
	if stored, _ := os.ReadFile(filepath.Join(fileStorageDir, id+".enc")); string(stored) != "data" {
		t.Fatalf("adopted blob = %q", stored)
	}
}

func TestChunkedUploadWithClientIDAdoptsAnInterruptedCompletionAfterTheClockMoved(t *testing.T) {
	client := useChunkedUploadStorage(t)
	id := clientIDFor(3600, clientIDTail)
	fields := chunkFieldsWithID(id)
	publishFileUploadFunc = func(*redis.Client, string, FileUploadRecord) error {
		return errors.New("redis went away")
	}
	if code, _ := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 1, fields, []byte("data"))); code != http.StatusInternalServerError {
		t.Fatalf("interrupted completion answered %d, want 500", code)
	}

	publishFileUploadFunc = publishFileUpload
	chunkClockFunc = func() time.Time { return time.Now().Add(48 * time.Hour) }
	code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 1, fields, []byte("data")))
	if code != http.StatusOK || string(response) != `{"status":"ok","newId":"`+id+`"}` {
		t.Fatalf("resend after the clock moved = %d %s, want the record adopted", code, response)
	}
	if client.Exists(getFileStoreKey(id), getSecretSeenKey(id)).Val() != 2 {
		t.Fatal("the record or the seen marker was lost")
	}
	if stored, _ := os.ReadFile(filepath.Join(fileStorageDir, id+".enc")); string(stored) != "data" {
		t.Fatalf("blob = %q, want it kept", stored)
	}
}

func TestChunkedUploadWithClientIDClockRefusalLeavesAnotherRecordAlone(t *testing.T) {
	client := useChunkedUploadStorage(t)
	id := clientIDFor(3600, clientIDTail)
	fields := chunkFieldsWithID(id)
	bodies := chunkBodies(fileChunkBytes, 5)
	apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 2, fields, bodies[0]))

	blob := filepath.Join(fileStorageDir, id+".enc")
	other, _ := json.Marshal(StoredFile{Encrypted: true, FileUri: "/elsewhere.enc", HashedKey: testFileHash})
	client.Set(getFileStoreKey(id), other, time.Minute)
	chunkClockFunc = func() time.Time { return time.Now().Add(3 * 24 * time.Hour) }

	code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 1, 2, fields, bodies[1]))
	if code != http.StatusOK || string(response) != `{"status":"exists"}` {
		t.Fatalf("clock refusal against another record = %d %s, want exists", code, response)
	}
	if client.Get(getFileStoreKey(id)).Val() != string(other) {
		t.Fatal("the other record was touched")
	}
	if _, err := os.Stat(blob); err != nil {
		t.Fatalf("the blob at the shared path was removed: %v", err)
	}
}

func TestSecretSeenOutlivesTheClockWindowOfTheLongestAcceptedMarker(t *testing.T) {
	const dayMs = int64(24 * time.Hour / time.Millisecond)
	for _, duration := range []int{1, 3600, 86400, 3*86400 + 17, maxDuration} {
		for hour := 0; hour < 48; hour++ {
			created := time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC).Add(time.Duration(hour) * time.Hour)
			serverDay := int((created.UnixMilli() + int64(duration)*1000 + dayMs - 1) / dayMs % expiryDays)
			aheadMarker := (serverDay + 1) % expiryDays
			if !expiryDayMatches(aheadMarker, created, duration) {
				t.Fatalf("a marker one day ahead must be accepted at creation (duration %d, hour %d)", duration, hour)
			}

			gone := created.Add(time.Duration(duration)*time.Second + secretIDReuseBlock + time.Minute)
			for retry := 1; retry <= maxDuration; retry += 3607 {
				if expiryDayMatches(aheadMarker, gone, retry) {
					t.Fatalf("duration %d, hour %d: once secretSeen expired, a save for duration %d still passes the clock check", duration, hour, retry)
				}
			}
		}
	}
}

func TestChunkedUploadWithClientIDParallelFirstSlicesAreNotDeclined(t *testing.T) {
	client := useChunkedUploadStorage(t)
	id := clientIDFor(3600, clientIDTail)
	bodies := chunkBodies(fileChunkBytes, 5)
	fields := chunkFieldsWithID(id)

	options := *client.Options()
	first := redis.NewClient(&options)
	t.Cleanup(func() { _ = first.Close() })
	var once sync.Once
	var parallel sync.WaitGroup
	var parallelCode int
	var parallelResponse []byte
	first.WrapProcess(func(process func(redis.Cmder) error) func(redis.Cmder) error {
		return func(cmd redis.Cmder) error {
			args := cmd.Args()
			if cmd.Name() == "set" && len(args) > 1 && args[1] == getFileUploadKey(testUploadID) {
				once.Do(func() {
					parallel.Add(1)
					go func() {
						defer parallel.Done()
						parallelCode, parallelResponse = apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 2, fields, bodies[0]))
					}()
					time.Sleep(60 * time.Millisecond)
				})
			}
			return process(cmd)
		}
	})
	fileUploadRedisFunc = func() *redis.Client { return first }

	code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 2, fields, bodies[0]))
	parallel.Wait()
	if code != http.StatusOK || string(response) != `{"status":"ok"}` {
		t.Fatalf("the slice that reserved the blob = %d %s, want ok", code, response)
	}
	if parallelCode != http.StatusOK || string(parallelResponse) != `{"status":"ok"}` {
		t.Fatalf("the parallel first slice = %d %s, want ok, never exists", parallelCode, parallelResponse)
	}

	if code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 1, 2, fields, bodies[1])); code != http.StatusOK || string(response) != `{"status":"ok","newId":"`+id+`"}` {
		t.Fatalf("last slice = %d %s, want the id", code, response)
	}
	if stored, _ := os.ReadFile(filepath.Join(fileStorageDir, id+".enc")); !bytes.Equal(stored, bytes.Join(bodies, nil)) {
		t.Fatalf("blob is %d bytes, want the chunks in order", len(stored))
	}
	if entries, _ := os.ReadDir(fileStorageDir); len(entries) != 1 {
		t.Fatalf("storage dir has %d blobs, want 1", len(entries))
	}
}

func TestChunkedUploadWithClientIDAnotherUploadOfTheSameIDIsDeclined(t *testing.T) {
	useChunkedUploadStorage(t)
	id := clientIDFor(3600, clientIDTail)
	fields := chunkFieldsWithID(id)

	if code, _ := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 2, fields, chunkBodies(fileChunkBytes, 5)[0])); code != http.StatusOK {
		t.Fatalf("first upload answered %d", code)
	}
	code, response := apiSaveSecretFile(chunkRequestWithFields("other1CCCCCCCCCCCCCCCC", 0, 2, fields, chunkBodies(fileChunkBytes, 5)[0]))
	if code != http.StatusOK || string(response) != `{"status":"exists"}` {
		t.Fatalf("another upload of a reserved id = %d %s, want exists", code, response)
	}
}

func TestChunkedUploadWithClientIDAnswersRetryableOnClaimContention(t *testing.T) {
	useChunkedUploadStorage(t)
	claimClientIDFunc = func(*redis.Client, string, string, []byte, time.Duration) (string, error) {
		return "error", errConsumeMessageContention
	}
	id := clientIDFor(3600, clientIDTail)

	code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 1, chunkFieldsWithID(id), []byte("data")))
	if code != http.StatusServiceUnavailable || string(response) != `{"status":"retry"}` {
		t.Fatalf("claim contention = %d %s, want 503 retry", code, response)
	}
}

func TestChunkedUploadWithClientIDDoesNotAdoptAnotherUploadsRecord(t *testing.T) {
	client := useChunkedUploadStorage(t)
	id := clientIDFor(3600, clientIDTail)
	blob := filepath.Join(fileStorageDir, id+".enc")
	bodies := chunkBodies(fileChunkBytes, 5)

	if code, _ := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 0, 2, chunkFieldsWithID(id), bodies[0])); code != http.StatusOK {
		t.Fatalf("slice 0 answered %d", code)
	}
	storeTestFile(t, client, id, StoredFile{Encrypted: true, FileUri: blob, HashedKey: testHashedKey, Version: secretSchemeV3}, time.Minute)

	code, response := apiSaveSecretFile(chunkRequestWithFields(testUploadID, 1, 2, chunkFieldsWithID(id), bodies[1]))
	if code != http.StatusOK || string(response) != `{"status":"exists"}` {
		t.Fatalf("completion over a record with another hash = %d %s, want exists", code, response)
	}
	if _, err := os.Stat(blob); err != nil {
		t.Fatalf("the other record's blob was removed: %v", err)
	}
	var record StoredFile
	raw, _ := client.Get(getFileStoreKey(id)).Result()
	_ = json.Unmarshal([]byte(raw), &record)
	if record.HashedKey != testHashedKey {
		t.Fatalf("the other record was changed: %#v", record)
	}
}
