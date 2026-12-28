import {SHARE_DURATION_OPTIONS} from './util.js';

export type Lang = 'en' | 'es' | 'fr' | 'ja' | 'id' | 'de' | 'pt' | 'ru' | 'tr';
type ShareKind = 'secret' | 'file';

export const langs: Lang[] = ['en', 'es', 'fr', 'ja', 'id', 'de', 'pt', 'ru', 'tr'];

export const langNames: Record<Lang, string> = {
    en: 'English',
    es: 'Español',
    fr: 'Français',
    ja: '日本語',
    id: 'Bahasa Indonesia',
    de: 'Deutsch',
    pt: 'Português',
    ru: 'Русский',
    tr: 'Türkçe',
};

export type Alternates = Record<Lang, string>;

export const pageAlternates = {
    home: {en: '/', es: '/es/', fr: '/fr/', ja: '/ja/', id: '/id/', de: '/de/', pt: '/pt/', ru: '/ru/', tr: '/tr/'},
    password: {
        en: '/share-password-securely/',
        es: '/es/compartir-contrasena/',
        fr: '/fr/envoyer-mot-de-passe/',
        ja: '/ja/password/',
        id: '/id/kirim-password/',
        de: '/de/passwort-sicher-versenden/',
        pt: '/pt/enviar-senha/',
        ru: '/ru/peredat-parol/',
        tr: '/tr/sifre-paylasma/',
    },
    file: {
        en: '/secure-file-sharing/',
        es: '/es/compartir-archivos/',
        fr: '/fr/envoyer-fichier-securise/',
        ja: '/ja/file/',
        id: '/id/kirim-file/',
        de: '/de/dateien-sicher-versenden/',
        pt: '/pt/enviar-arquivos/',
        ru: '/ru/peredat-fayl/',
        tr: '/tr/dosya-gonder/',
    },
} satisfies Record<string, Alternates>;

interface UiText {
    shareTitle: string;
    secretLabel: string;
    secretPlaceholder: string;
    createLink: string;
    passphraseLabel: string;
    passphrasePlaceholder: string;
    expireAfter: string;
    durations: Record<number, string>;
    usageAllowed: Record<ShareKind, string>;
    usage: (count: number, kind: ShareKind) => string;
    setPassphrase: string;
    encryptionNote: string;
    linkReadyTitle: string;
    linkReadyExpiry: string;
    linkReadyUses: string;
    linkInputLabel: string;
    copy: string;
    shareLink: string;
    linkActions: string;
    sendAnother: string;
    reference: string;
    fileTitle: string;
    chooseFile: string;
    dropFile: string;
    fileHint: (maxMb: number) => string;
    chooseAnother: string;
    removeFile: string;
    addFiles: string;
}

export const ui: Record<Lang, UiText> = {
    en: {
        shareTitle: 'Send a one-time secret',
        secretLabel: 'Secret message',
        secretPlaceholder: 'Paste a password, API key, or private note',
        createLink: 'Create one-time link',
        passphraseLabel: 'Optional passphrase the recipient must know if set',
        passphrasePlaceholder: 'Optional passphrase',
        expireAfter: 'Expire after',
        durations: Object.fromEntries(SHARE_DURATION_OPTIONS.map(({value, label}) => [value, label])),
        usageAllowed: {secret: 'Views allowed', file: 'Downloads allowed'},
        usage: (count, kind) => `${count} ${kind === 'file' ? 'download' : 'view'}${count === 1 ? '' : 's'}`,
        setPassphrase: 'Set passphrase',
        encryptionNote: 'End-to-end encrypted in your browser. The key never reaches our servers.',
        linkReadyTitle: 'Your one-time secret link is ready',
        linkReadyExpiry: 'Expires in 1 day',
        linkReadyUses: '1 view',
        linkInputLabel: 'Secret one-time link',
        copy: 'Copy',
        shareLink: 'Share link',
        linkActions: 'Link actions',
        sendAnother: 'Send another secret',
        reference: 'Reference',
        fileTitle: 'Send files securely with a one-time download link',
        chooseFile: 'Choose files',
        dropFile: 'or drop files here',
        fileHint: (maxMb) => `Any file type, up to ${maxMb} MB in total`,
        chooseAnother: 'Choose another',
        removeFile: 'Remove file',
        addFiles: 'Add files',
    },
    es: {
        shareTitle: 'Crea un enlace de un solo uso',
        secretLabel: 'Mensaje secreto',
        secretPlaceholder: 'Pega una contraseña, una clave API o una nota privada',
        createLink: 'Crear enlace',
        passphraseLabel: 'Frase de acceso que el destinatario tendrá que escribir (opcional)',
        passphrasePlaceholder: 'Frase de acceso (opcional)',
        expireAfter: 'Caducidad',
        durations: {3600: '1 hora', 86400: '1 día', 259200: '3 días', 432000: '5 días', 604800: '7 días', 2592000: '30 días'},
        usageAllowed: {secret: 'Vistas permitidas', file: 'Descargas permitidas'},
        usage: (count, kind) => `${count} ${kind === 'file' ? 'descarga' : 'vista'}${count === 1 ? '' : 's'}`,
        setPassphrase: 'Añadir frase de acceso',
        encryptionNote: 'Se cifra en tu navegador. La clave nunca llega a nuestros servidores.',
        linkReadyTitle: 'Tu enlace está listo',
        linkReadyExpiry: 'Caduca en 1 día',
        linkReadyUses: '1 vista',
        linkInputLabel: 'Enlace de un solo uso',
        copy: 'Copiar',
        shareLink: 'Compartir',
        linkActions: 'Acciones del enlace',
        sendAnother: 'Crear otro enlace',
        reference: 'Etiqueta',
        fileTitle: 'Envía documentos y archivos de forma segura',
        chooseFile: 'Elegir archivos',
        dropFile: 'o arrástralos aquí',
        fileHint: (maxMb) => `Cualquier tipo de archivo, hasta ${maxMb} MB en total`,
        chooseAnother: 'Elegir otro',
        removeFile: 'Quitar archivo',
        addFiles: 'Añadir archivos',
    },
    fr: {
        shareTitle: 'Créer un lien à usage unique',
        secretLabel: 'Message secret',
        secretPlaceholder: 'Collez un mot de passe, une clé API ou une note privée',
        createLink: 'Créer le lien',
        passphraseLabel: 'Phrase secrète que le destinataire devra saisir (facultatif)',
        passphrasePlaceholder: 'Phrase secrète (facultatif)',
        expireAfter: 'Durée de validité',
        durations: {3600: '1 heure', 86400: '1 jour', 259200: '3 jours', 432000: '5 jours', 604800: '7 jours', 2592000: '30 jours'},
        usageAllowed: {secret: 'Nombre de lectures', file: 'Nombre de téléchargements'},
        usage: (count, kind) => `${count} ${kind === 'file' ? 'téléchargement' : 'lecture'}${count === 1 ? '' : 's'}`,
        setPassphrase: 'Ajouter une phrase secrète',
        encryptionNote: 'Chiffré directement dans votre navigateur. La clé n’arrive jamais sur nos serveurs.',
        linkReadyTitle: 'Votre lien est prêt',
        linkReadyExpiry: 'Expire dans 1 jour',
        linkReadyUses: '1 lecture',
        linkInputLabel: 'Lien à usage unique',
        copy: 'Copier',
        shareLink: 'Partager',
        linkActions: 'Actions du lien',
        sendAnother: 'Créer un autre lien',
        reference: 'Libellé',
        fileTitle: 'Envoyer un fichier en toute sécurité',
        chooseFile: 'Choisir des fichiers',
        dropFile: 'ou déposez-les ici',
        fileHint: (maxMb) => `Tous types de fichiers, jusqu’à ${maxMb} Mo au total`,
        chooseAnother: 'En choisir un autre',
        removeFile: 'Retirer le fichier',
        addFiles: 'Ajouter des fichiers',
    },
    ja: {
        shareTitle: 'ワンタイムURLで安全に送る',
        secretLabel: '送る内容',
        secretPlaceholder: 'パスワードやAPIキーなど、送りたい内容を貼り付け',
        createLink: 'ワンタイムURLを作成',
        passphraseLabel: '受信者が開くときに入力する合言葉（任意）',
        passphrasePlaceholder: '合言葉（任意）',
        expireAfter: '有効期限',
        durations: {3600: '1時間', 86400: '1日', 259200: '3日', 432000: '5日', 604800: '7日', 2592000: '30日'},
        usageAllowed: {secret: '閲覧回数', file: 'ダウンロード回数'},
        usage: (count) => (count === 1 ? '1回のみ' : `${count}回まで`),
        setPassphrase: '合言葉を設定',
        encryptionNote: 'ブラウザ内で暗号化。復号キーはサーバーに送られません。',
        linkReadyTitle: 'ワンタイムURLができました',
        linkReadyExpiry: '有効期限 1日',
        linkReadyUses: '閲覧1回のみ',
        linkInputLabel: 'ワンタイムURL',
        copy: 'コピー',
        shareLink: 'リンクを共有',
        linkActions: 'リンクの操作',
        sendAnother: 'もう1件送る',
        reference: 'ラベル',
        fileTitle: 'ワンタイムURLでファイルを安全に送る',
        chooseFile: 'ファイルを選択',
        dropFile: 'またはここにドロップ',
        fileHint: (maxMb) => `複数選択可・形式を問わず合計${maxMb}MBまで`,
        chooseAnother: '別のファイルを選ぶ',
        removeFile: '選択を解除',
        addFiles: 'ファイルを追加',
    },
    id: {
        shareTitle: 'Buat link sekali pakai',
        secretLabel: 'Teks rahasia',
        secretPlaceholder: 'Tempel password, API key, atau catatan pribadi',
        createLink: 'Buat link',
        passphraseLabel: 'Kode akses yang harus dimasukkan penerima (opsional)',
        passphrasePlaceholder: 'Kode akses (opsional)',
        expireAfter: 'Masa berlaku',
        durations: {3600: '1 jam', 86400: '1 hari', 259200: '3 hari', 432000: '5 hari', 604800: '7 hari', 2592000: '30 hari'},
        usageAllowed: {secret: 'Berapa kali bisa dibuka', file: 'Berapa kali bisa diunduh'},
        usage: (count, kind) => `${count} kali ${kind === 'file' ? 'diunduh' : 'dibuka'}`,
        setPassphrase: 'Kunci dengan kode akses',
        encryptionNote: 'Dienkripsi langsung di browser kamu. Kuncinya tidak pernah sampai ke server kami.',
        linkReadyTitle: 'Link kamu sudah siap',
        linkReadyExpiry: 'Berlaku 1 hari',
        linkReadyUses: '1 kali dibuka',
        linkInputLabel: 'Link sekali pakai',
        copy: 'Salin',
        shareLink: 'Bagikan',
        linkActions: 'Aksi link',
        sendAnother: 'Buat link baru',
        reference: 'Label',
        fileTitle: 'Kirim file dan foto KTP dengan aman',
        chooseFile: 'Pilih file',
        dropFile: 'atau seret file ke sini',
        fileHint: (maxMb) => `Semua jenis file, bisa beberapa sekaligus, total maksimal ${maxMb} MB`,
        chooseAnother: 'Pilih file lain',
        removeFile: 'Hapus file',
        addFiles: 'Tambah file',
    },
    de: {
        shareTitle: 'Einmal-Link erstellen',
        secretLabel: 'Geheime Nachricht',
        secretPlaceholder: 'Passwort, API-Schlüssel oder private Notiz einfügen',
        createLink: 'Link erstellen',
        passphraseLabel: 'Passphrase, die der Empfänger zum Öffnen eingeben muss (optional)',
        passphrasePlaceholder: 'Passphrase (optional)',
        expireAfter: 'Läuft ab nach',
        durations: {3600: '1 Stunde', 86400: '1 Tag', 259200: '3 Tagen', 432000: '5 Tagen', 604800: '7 Tagen', 2592000: '30 Tagen'},
        usageAllowed: {secret: 'Erlaubte Aufrufe', file: 'Erlaubte Downloads'},
        usage: (count, kind) => (kind === 'file'
            ? `${count} ${count === 1 ? 'Download' : 'Downloads'}`
            : `${count} ${count === 1 ? 'Aufruf' : 'Aufrufe'}`),
        setPassphrase: 'Passphrase festlegen',
        encryptionNote: 'Wird direkt in Ihrem Browser verschlüsselt. Der Schlüssel erreicht nie unsere Server.',
        linkReadyTitle: 'Ihr Einmal-Link ist fertig',
        linkReadyExpiry: 'Läuft ab in 1 Tag',
        linkReadyUses: '1 Aufruf',
        linkInputLabel: 'Einmal-Link',
        copy: 'Kopieren',
        shareLink: 'Teilen',
        linkActions: 'Link-Aktionen',
        sendAnother: 'Neuen Link erstellen',
        reference: 'Bezeichnung',
        fileTitle: 'Dateien sicher versenden',
        chooseFile: 'Dateien auswählen',
        dropFile: 'oder Dateien hierher ziehen',
        fileHint: (maxMb) => `Jeder Dateityp, insgesamt bis ${maxMb} MB`,
        chooseAnother: 'Andere wählen',
        removeFile: 'Datei entfernen',
        addFiles: 'Dateien hinzufügen',
    },
    pt: {
        shareTitle: 'Criar um link de uso único',
        secretLabel: 'Mensagem secreta',
        secretPlaceholder: 'Cole uma senha, uma chave de API ou uma nota privada',
        createLink: 'Criar link',
        passphraseLabel: 'Frase secreta que o destinatário vai digitar para abrir (opcional)',
        passphrasePlaceholder: 'Frase secreta (opcional)',
        expireAfter: 'Validade',
        durations: {3600: '1 hora', 86400: '1 dia', 259200: '3 dias', 432000: '5 dias', 604800: '7 dias', 2592000: '30 dias'},
        usageAllowed: {secret: 'Visualizações permitidas', file: 'Downloads permitidos'},
        usage: (count, kind) => (kind === 'file'
            ? `${count} ${count === 1 ? 'download' : 'downloads'}`
            : `${count} ${count === 1 ? 'visualização' : 'visualizações'}`),
        setPassphrase: 'Adicionar frase secreta',
        encryptionNote: 'Criptografado direto no seu navegador. A chave nunca chega aos nossos servidores.',
        linkReadyTitle: 'Seu link está pronto',
        linkReadyExpiry: 'Expira em 1 dia',
        linkReadyUses: '1 visualização',
        linkInputLabel: 'Link de uso único',
        copy: 'Copiar',
        shareLink: 'Compartilhar',
        linkActions: 'Ações do link',
        sendAnother: 'Criar outro link',
        reference: 'Etiqueta',
        fileTitle: 'Enviar arquivos com segurança',
        chooseFile: 'Escolher arquivos',
        dropFile: 'ou arraste os arquivos aqui',
        fileHint: (maxMb) => `Qualquer tipo de arquivo, até ${maxMb} MB no total`,
        chooseAnother: 'Escolher outro',
        removeFile: 'Remover arquivo',
        addFiles: 'Adicionar arquivos',
    },
    ru: {
        shareTitle: 'Создать одноразовую ссылку',
        secretLabel: 'Секрет',
        secretPlaceholder: 'Вставьте пароль, API-ключ или любой секретный текст',
        createLink: 'Создать ссылку',
        passphraseLabel: 'Пароль, который получатель введёт, чтобы открыть ссылку (необязательно)',
        passphrasePlaceholder: 'Пароль на ссылку (необязательно)',
        expireAfter: 'Время жизни',
        durations: {3600: '1 час', 86400: '1 день', 259200: '3 дня', 432000: '5 дней', 604800: '7 дней', 2592000: '30 дней'},
        usageAllowed: {secret: 'Сколько раз можно открыть', file: 'Сколько раз можно скачать'},
        usage: (count, kind) => {
            const few = count % 10 >= 2 && count % 10 <= 4 && (count % 100 < 10 || count % 100 >= 20);
            const one = count % 10 === 1 && count % 100 !== 11;
            if (kind === 'file') return `${count} ${one ? 'скачивание' : few ? 'скачивания' : 'скачиваний'}`;
            return `${count} ${one ? 'просмотр' : few ? 'просмотра' : 'просмотров'}`;
        },
        setPassphrase: 'Защитить паролем',
        encryptionNote: 'Шифруется прямо в браузере. Ключ на наш сервер не попадает.',
        linkReadyTitle: 'Ссылка готова',
        linkReadyExpiry: 'Действует 1 день',
        linkReadyUses: '1 просмотр',
        linkInputLabel: 'Одноразовая ссылка',
        copy: 'Копировать',
        shareLink: 'Поделиться ссылкой',
        linkActions: 'Действия со ссылкой',
        sendAnother: 'Создать ещё одну ссылку',
        reference: 'Метка',
        fileTitle: 'Передать файл по одноразовой ссылке',
        chooseFile: 'Выбрать файлы',
        dropFile: 'или перетащите их сюда',
        fileHint: (maxMb) => `Любые файлы, всего до ${maxMb} МБ`,
        chooseAnother: 'Выбрать другие',
        removeFile: 'Убрать файл',
        addFiles: 'Добавить ещё',
    },
    tr: {
        shareTitle: 'Tek kullanımlık link oluştur',
        secretLabel: 'Gizli not',
        secretPlaceholder: 'Şifreyi, API anahtarını ya da gizli notunuzu buraya yapıştırın',
        createLink: 'Link oluştur',
        passphraseLabel: 'Alıcının linki açmak için gireceği parola (isteğe bağlı)',
        passphrasePlaceholder: 'Link parolası (isteğe bağlı)',
        expireAfter: 'Geçerlilik süresi',
        durations: {3600: '1 saat', 86400: '1 gün', 259200: '3 gün', 432000: '5 gün', 604800: '7 gün', 2592000: '30 gün'},
        usageAllowed: {secret: 'Kaç kez açılabilir', file: 'Kaç kez indirilebilir'},
        usage: (count, kind) => `${count === 1 ? 'Tek' : count} ${kind === 'file' ? 'indirme' : 'görüntüleme'}`,
        setPassphrase: 'Parolayla koru',
        encryptionNote: 'Doğrudan tarayıcınızda şifrelenir. Anahtar sunucumuza hiç gitmez.',
        linkReadyTitle: 'Linkiniz hazır',
        linkReadyExpiry: '1 gün geçerli',
        linkReadyUses: 'Tek görüntüleme',
        linkInputLabel: 'Tek kullanımlık link',
        copy: 'Kopyala',
        shareLink: 'Paylaş',
        linkActions: 'Link işlemleri',
        sendAnother: 'Yeni link oluştur',
        reference: 'Etiket',
        fileTitle: 'Dosyayı tek kullanımlık linkle gönderin',
        chooseFile: 'Dosya seç',
        dropFile: 'ya da buraya sürükleyin',
        fileHint: (maxMb) => `Her türlü dosya, toplam ${maxMb} MB’a kadar`,
        chooseAnother: 'Başka dosya seç',
        removeFile: 'Dosyayı kaldır',
        addFiles: 'Dosya ekle',
    },
};

interface NavText {
    githubLabel: string;
    about: string;
    privacy: string;
    contact: string;
}

export const navText: Record<Exclude<Lang, 'en'>, NavText> = {
    es: {
        githubLabel: 'Código fuente en GitHub',
        about: 'Acerca de',
        privacy: 'Privacidad',
        contact: 'Contacto',
    },
    fr: {
        githubLabel: 'Code source sur GitHub',
        about: 'À propos',
        privacy: 'Confidentialité',
        contact: 'Contact',
    },
    ja: {
        githubLabel: 'GitHubのソースコード',
        about: '1time.ioについて',
        privacy: 'プライバシー',
        contact: 'お問い合わせ',
    },
    id: {
        githubLabel: 'Kode sumber di GitHub',
        about: 'Tentang',
        privacy: 'Privasi',
        contact: 'Kontak',
    },
    de: {
        githubLabel: 'Quellcode auf GitHub',
        about: 'Über uns',
        privacy: 'Datenschutz',
        contact: 'Kontakt',
    },
    pt: {
        githubLabel: 'Código-fonte no GitHub',
        about: 'Sobre',
        privacy: 'Privacidade',
        contact: 'Contato',
    },
    ru: {
        githubLabel: 'Исходный код на GitHub',
        about: 'О сервисе',
        privacy: 'Конфиденциальность',
        contact: 'Контакты',
    },
    tr: {
        githubLabel: 'GitHub’daki kaynak kod',
        about: 'Hakkımızda',
        privacy: 'Gizlilik',
        contact: 'İletişim',
    },
};

interface LinkReadyText {
    title: string;
    usesOne: string;
    usesOther: string;
    warning: string;
    reset: string;
    inputLabel: string;
}

interface IslandText {
    busy: string;
    createError: string;
    uploading: string;
    progressEncrypting: string;
    progressUploading: string;
    progressPreparing: string;
    helpEncrypting: string;
    helpUploading: string;
    tooLarge: string;
    linkFailed: string;
    uploadFailed: string;
    multiSummary: string;
    zipNote: string;
    removeAll: string;
    expiry: string;
    copied: string;
    alreadyCopied: string;
    linkReady: Record<ShareKind, LinkReadyText>;
}

// Text the islands write after an interaction. English stays as the islands'
// built-in default, so English pages carry none of these attributes.
const islandText: Record<Exclude<Lang, 'en'>, IslandText> = {
    es: {
        busy: 'Cifrando…',
        createError: 'No se pudo crear el enlace. Inténtalo de nuevo.',
        uploading: 'Subiendo… {percent}%',
        progressEncrypting: 'Cifrando el archivo en tu navegador…',
        progressUploading: 'Subiendo el archivo cifrado…',
        progressPreparing: 'Preparando',
        helpEncrypting: 'El archivo se cifra en tu dispositivo antes de subirlo.',
        helpUploading: 'Al servidor solo se envía el archivo cifrado.',
        tooLarge: 'El archivo supera el límite de {mb} MB',
        linkFailed: 'No se pudo crear el enlace del archivo. Inténtalo de nuevo.',
        uploadFailed: 'No se pudo cifrar o subir el archivo. Inténtalo de nuevo.',
        multiSummary: '{count} archivos · {size}',
        zipNote: 'Se envían en un solo archivo zip',
        removeAll: 'Quitar todos',
        expiry: 'Caduca en {duration}',
        copied: 'Copiado',
        alreadyCopied: 'Ya está copiado',
        linkReady: {
            secret: {
                title: 'Tu enlace está listo',
                usesOne: '{count} vista',
                usesOther: '{count} vistas',
                warning: 'Este enlace solo aparece en esta página. No podemos volver a mostrártelo ni leer el secreto: '
                    + 'la clave va en el enlace después del #, y el navegador nunca envía esa parte a nuestros servidores.',
                reset: 'Crear otro enlace',
                inputLabel: 'Enlace de un solo uso',
            },
            file: {
                title: 'Tu enlace de descarga está listo',
                usesOne: '{count} descarga',
                usesOther: '{count} descargas',
                warning: 'Este enlace solo aparece en esta página. No podemos volver a mostrártelo ni abrir el archivo: '
                    + 'la clave va en el enlace después del #, y el navegador nunca envía esa parte a nuestros servidores.',
                reset: 'Enviar otro archivo',
                inputLabel: 'Enlace de descarga de un solo uso',
            },
        },
    },
    fr: {
        busy: 'Chiffrement…',
        createError: 'Impossible de créer le lien. Réessayez.',
        uploading: 'Envoi… {percent} %',
        progressEncrypting: 'Chiffrement du fichier dans votre navigateur…',
        progressUploading: 'Envoi du fichier chiffré…',
        progressPreparing: 'Préparation',
        helpEncrypting: 'Le fichier est chiffré sur votre appareil avant l’envoi.',
        helpUploading: 'Seul le fichier chiffré est envoyé au serveur.',
        tooLarge: 'Le fichier dépasse la limite de {mb} Mo',
        linkFailed: 'Impossible de créer le lien du fichier. Réessayez.',
        uploadFailed: 'Impossible de chiffrer ou d’envoyer le fichier. Réessayez.',
        multiSummary: '{count} fichiers · {size}',
        zipNote: 'Envoyés dans un seul fichier zip',
        removeAll: 'Tout retirer',
        expiry: 'Expire dans {duration}',
        copied: 'Copié',
        alreadyCopied: 'Déjà copié',
        linkReady: {
            secret: {
                title: 'Votre lien est prêt',
                usesOne: '{count} lecture',
                usesOther: '{count} lectures',
                warning: 'Ce lien n’apparaît que sur cette page. Nous ne pouvons ni vous le réafficher ni lire le secret : '
                    + 'la clé se trouve dans le lien après le #, et le navigateur n’envoie jamais cette partie à nos serveurs.',
                reset: 'Créer un autre lien',
                inputLabel: 'Lien à usage unique',
            },
            file: {
                title: 'Votre lien de téléchargement est prêt',
                usesOne: '{count} téléchargement',
                usesOther: '{count} téléchargements',
                warning: 'Ce lien n’apparaît que sur cette page. Nous ne pouvons ni vous le réafficher ni ouvrir le fichier : '
                    + 'la clé se trouve dans le lien après le #, et le navigateur n’envoie jamais cette partie à nos serveurs.',
                reset: 'Envoyer un autre fichier',
                inputLabel: 'Lien de téléchargement à usage unique',
            },
        },
    },
    ja: {
        busy: '暗号化中…',
        createError: 'URLを作成できませんでした。もう一度お試しください。',
        uploading: 'アップロード中 {percent}%…',
        progressEncrypting: 'ブラウザでファイルを暗号化しています…',
        progressUploading: '暗号化したファイルをアップロードしています…',
        progressPreparing: '準備中',
        helpEncrypting: 'ファイルはアップロード前にお使いの端末で暗号化されます。',
        helpUploading: 'サーバーに送られるのは暗号化されたファイルだけです。',
        tooLarge: 'ファイルが上限の{mb}MBを超えています',
        linkFailed: 'ファイルのURLを作成できませんでした。もう一度お試しください。',
        uploadFailed: 'ファイルの暗号化またはアップロードに失敗しました。もう一度お試しください。',
        multiSummary: 'ファイル{count}件 · {size}',
        zipNote: '1つのZIPにまとめて送信します',
        removeAll: 'すべて解除',
        expiry: '有効期限 {duration}',
        copied: 'コピーしました',
        alreadyCopied: 'コピー済み',
        linkReady: {
            secret: {
                title: 'ワンタイムURLができました',
                usesOne: '閲覧{count}回のみ',
                usesOther: '閲覧{count}回まで',
                warning: 'このURLはこのページでしか表示されません。あとから再表示はできず、運営側も内容を読めません。'
                    + '復号キーはURLの「#」以降にあり、サーバーには送られないためです。',
                reset: 'もう1件送る',
                inputLabel: 'ワンタイムURL',
            },
            file: {
                title: 'ファイルのワンタイムURLができました',
                usesOne: 'ダウンロード{count}回のみ',
                usesOther: 'ダウンロード{count}回まで',
                warning: 'このURLはこのページでしか表示されません。あとから再表示はできず、運営側もファイルの中身を読めません。'
                    + '復号キーはURLの「#」以降にあり、サーバーには送られないためです。',
                reset: '別のファイルを送る',
                inputLabel: 'ファイルのワンタイムURL',
            },
        },
    },
    id: {
        busy: 'Mengenkripsi…',
        createError: 'Gagal membuat link. Coba lagi.',
        uploading: 'Mengunggah… {percent}%',
        progressEncrypting: 'Mengenkripsi file di browser kamu…',
        progressUploading: 'Mengunggah file terenkripsi…',
        progressPreparing: 'Menyiapkan',
        helpEncrypting: 'File dienkripsi di perangkat kamu sebelum diunggah.',
        helpUploading: 'Yang dikirim ke server hanya file terenkripsi.',
        tooLarge: 'Ukuran file melebihi batas {mb} MB',
        linkFailed: 'Gagal membuat link file. Coba lagi.',
        uploadFailed: 'Gagal mengenkripsi atau mengunggah file. Coba lagi.',
        multiSummary: '{count} file · {size}',
        zipNote: 'Dikirim sebagai satu file zip',
        removeAll: 'Hapus semua',
        expiry: 'Berlaku {duration}',
        copied: 'Tersalin',
        alreadyCopied: 'Sudah tersalin',
        linkReady: {
            secret: {
                title: 'Link kamu sudah siap',
                usesOne: '{count} kali dibuka',
                usesOther: '{count} kali dibuka',
                warning: 'Link ini hanya muncul di halaman ini. Kami tidak bisa menampilkannya lagi, dan kami juga tidak bisa membaca isinya: '
                    + 'kuncinya ada di link setelah tanda #, dan browser tidak pernah mengirim bagian itu ke server.',
                reset: 'Buat link baru',
                inputLabel: 'Link sekali pakai',
            },
            file: {
                title: 'Link download kamu sudah siap',
                usesOne: '{count} kali diunduh',
                usesOther: '{count} kali diunduh',
                warning: 'Link ini hanya muncul di halaman ini. Kami tidak bisa menampilkannya lagi, dan kami juga tidak bisa membuka file-nya: '
                    + 'kuncinya ada di link setelah tanda #, dan browser tidak pernah mengirim bagian itu ke server.',
                reset: 'Kirim file lain',
                inputLabel: 'Link download sekali pakai',
            },
        },
    },
    de: {
        busy: 'Wird verschlüsselt…',
        createError: 'Der Link konnte nicht erstellt werden. Bitte versuchen Sie es erneut.',
        uploading: 'Wird hochgeladen… {percent} %',
        progressEncrypting: 'Datei wird in Ihrem Browser verschlüsselt…',
        progressUploading: 'Verschlüsselte Datei wird hochgeladen…',
        progressPreparing: 'Vorbereitung',
        helpEncrypting: 'Die Datei wird vor dem Hochladen auf Ihrem Gerät verschlüsselt.',
        helpUploading: 'Zum Server wird nur die verschlüsselte Datei gesendet.',
        tooLarge: 'Die Datei überschreitet das Limit von {mb} MB',
        linkFailed: 'Der Datei-Link konnte nicht erstellt werden. Bitte versuchen Sie es erneut.',
        uploadFailed: 'Die Datei konnte nicht verschlüsselt oder hochgeladen werden. Bitte versuchen Sie es erneut.',
        multiSummary: '{count} Dateien · {size}',
        zipNote: 'Werden als eine ZIP-Datei gesendet',
        removeAll: 'Alle entfernen',
        expiry: 'Läuft ab in {duration}',
        copied: 'Kopiert',
        alreadyCopied: 'Bereits kopiert',
        linkReady: {
            secret: {
                title: 'Ihr Einmal-Link ist fertig',
                usesOne: '{count} Aufruf',
                usesOther: '{count} Aufrufe',
                warning: 'Dieser Link wird nur auf dieser Seite angezeigt. Wir können ihn Ihnen nicht noch einmal zeigen und den Inhalt nicht lesen: '
                    + 'Der Schlüssel steht im Link hinter dem #, und diesen Teil sendet der Browser nie an unsere Server.',
                reset: 'Neuen Link erstellen',
                inputLabel: 'Einmal-Link',
            },
            file: {
                title: 'Ihr Download-Link ist fertig',
                usesOne: '{count} Download',
                usesOther: '{count} Downloads',
                warning: 'Dieser Link wird nur auf dieser Seite angezeigt. Wir können ihn Ihnen nicht noch einmal zeigen und die Datei nicht öffnen: '
                    + 'Der Schlüssel steht im Link hinter dem #, und diesen Teil sendet der Browser nie an unsere Server.',
                reset: 'Weitere Datei senden',
                inputLabel: 'Download-Link',
            },
        },
    },
    pt: {
        busy: 'Criptografando…',
        createError: 'Não foi possível criar o link. Tente novamente.',
        uploading: 'Enviando… {percent}%',
        progressEncrypting: 'Criptografando o arquivo no seu navegador…',
        progressUploading: 'Enviando o arquivo criptografado…',
        progressPreparing: 'Preparando',
        helpEncrypting: 'O arquivo é criptografado no seu dispositivo antes do envio.',
        helpUploading: 'Só o arquivo criptografado é enviado ao servidor.',
        tooLarge: 'O arquivo ultrapassa o limite de {mb} MB',
        linkFailed: 'Não foi possível criar o link do arquivo. Tente novamente.',
        uploadFailed: 'Não foi possível criptografar ou enviar o arquivo. Tente novamente.',
        multiSummary: '{count} arquivos · {size}',
        zipNote: 'Enviados em um único arquivo zip',
        removeAll: 'Remover todos',
        expiry: 'Expira em {duration}',
        copied: 'Copiado',
        alreadyCopied: 'Já copiado',
        linkReady: {
            secret: {
                title: 'Seu link está pronto',
                usesOne: '{count} visualização',
                usesOther: '{count} visualizações',
                warning: 'Este link só aparece nesta página. Não conseguimos mostrá-lo de novo nem ler o segredo: '
                    + 'a chave fica no link depois do #, e o navegador nunca envia essa parte aos nossos servidores.',
                reset: 'Criar outro link',
                inputLabel: 'Link de uso único',
            },
            file: {
                title: 'Seu link de download está pronto',
                usesOne: '{count} download',
                usesOther: '{count} downloads',
                warning: 'Este link só aparece nesta página. Não conseguimos mostrá-lo de novo nem abrir o arquivo: '
                    + 'a chave fica no link depois do #, e o navegador nunca envia essa parte aos nossos servidores.',
                reset: 'Enviar outro arquivo',
                inputLabel: 'Link de download de uso único',
            },
        },
    },
    ru: {
        busy: 'Шифруем…',
        createError: 'Не получилось создать ссылку. Попробуйте ещё раз.',
        uploading: 'Загружаем… {percent}%',
        progressEncrypting: 'Шифруем файл в браузере…',
        progressUploading: 'Загружаем зашифрованный файл…',
        progressPreparing: 'Готовим',
        helpEncrypting: 'Файл шифруется на вашем устройстве ещё до загрузки.',
        helpUploading: 'На сервер уходит только зашифрованный файл.',
        tooLarge: 'Файл больше {mb} МБ',
        linkFailed: 'Не получилось создать ссылку на файл. Попробуйте ещё раз.',
        uploadFailed: 'Не получилось зашифровать или загрузить файл. Попробуйте ещё раз.',
        multiSummary: 'Файлов: {count} · {size}',
        zipNote: 'Отправим одним zip-архивом',
        removeAll: 'Убрать все',
        expiry: 'Действует {duration}',
        copied: 'Скопировано',
        alreadyCopied: 'Уже скопировано',
        linkReady: {
            secret: {
                title: 'Ссылка готова',
                usesOne: '{count} просмотр',
                usesOther: 'Просмотров: {count}',
                warning: 'Ссылка есть только на этой странице. Показать её ещё раз мы не сможем, а прочитать секрет не можем: '
                    + 'ключ стоит в ссылке после #, и эту часть адреса браузер на сервер не отправляет.',
                reset: 'Создать ещё одну ссылку',
                inputLabel: 'Одноразовая ссылка',
            },
            file: {
                title: 'Ссылка на файл готова',
                usesOne: '{count} скачивание',
                usesOther: 'Скачиваний: {count}',
                warning: 'Ссылка есть только на этой странице. Показать её ещё раз мы не сможем, а открыть файл не можем: '
                    + 'ключ стоит в ссылке после #, и эту часть адреса браузер на сервер не отправляет.',
                reset: 'Отправить ещё один файл',
                inputLabel: 'Одноразовая ссылка на файл',
            },
        },
    },
    tr: {
        busy: 'Şifreleniyor…',
        createError: 'Link oluşturulamadı. Tekrar deneyin.',
        uploading: 'Yükleniyor… %{percent}',
        progressEncrypting: 'Dosya tarayıcınızda şifreleniyor…',
        progressUploading: 'Şifreli dosya yükleniyor…',
        progressPreparing: 'Hazırlanıyor',
        helpEncrypting: 'Dosya yüklenmeden önce cihazınızda şifrelenir.',
        helpUploading: 'Sunucuya yalnızca şifreli dosya gider.',
        tooLarge: 'Dosya {mb} MB sınırını aşıyor',
        linkFailed: 'Dosya linki oluşturulamadı. Tekrar deneyin.',
        uploadFailed: 'Dosya şifrelenemedi ya da yüklenemedi. Tekrar deneyin.',
        multiSummary: '{count} dosya · {size}',
        zipNote: 'Tek bir zip dosyası olarak gönderilecek',
        removeAll: 'Tümünü kaldır',
        expiry: '{duration} geçerli',
        copied: 'Kopyalandı',
        alreadyCopied: 'Zaten kopyalandı',
        linkReady: {
            secret: {
                title: 'Linkiniz hazır',
                usesOne: 'Tek görüntüleme',
                usesOther: '{count} görüntüleme',
                warning: 'Bu link yalnızca bu sayfada var. Size tekrar gösteremeyiz, gizli notu da okuyamayız: '
                    + 'anahtar linkte # işaretinden sonra duruyor ve tarayıcı bu kısmı sunucuya hiç göndermiyor.',
                reset: 'Yeni link oluştur',
                inputLabel: 'Tek kullanımlık link',
            },
            file: {
                title: 'İndirme linkiniz hazır',
                usesOne: 'Tek indirme',
                usesOther: '{count} indirme',
                warning: 'Bu link yalnızca bu sayfada var. Size tekrar gösteremeyiz, dosyayı da açamayız: '
                    + 'anahtar linkte # işaretinden sonra duruyor ve tarayıcı bu kısmı sunucuya hiç göndermiyor.',
                reset: 'Başka bir dosya gönder',
                inputLabel: 'Tek kullanımlık indirme linki',
            },
        },
    },
};

export function messageFormData(lang: Lang) {
    if (lang === 'en') return {};
    const t = islandText[lang];
    return {
        'data-busy-label': t.busy,
        'data-error': t.createError,
    };
}

export function fileFormData(lang: Lang) {
    if (lang === 'en') return {};
    const t = islandText[lang];
    return {
        'data-busy-label': t.busy,
        'data-uploading-label': t.uploading,
        'data-progress-encrypting': t.progressEncrypting,
        'data-progress-uploading': t.progressUploading,
        'data-progress-preparing': t.progressPreparing,
        'data-help-encrypting': t.helpEncrypting,
        'data-help-uploading': t.helpUploading,
        'data-too-large': t.tooLarge,
        'data-link-failed': t.linkFailed,
        'data-upload-failed': t.uploadFailed,
        'data-multi-summary': t.multiSummary,
        'data-zip-note': t.zipNote,
        'data-remove-all': t.removeAll,
    };
}

export function linkReadyData(lang: Lang, kind: ShareKind) {
    if (lang === 'en') return {};
    const t = islandText[lang];
    const r = t.linkReady[kind];
    return {
        'data-title': r.title,
        'data-expiry': t.expiry,
        'data-uses-one': r.usesOne,
        'data-uses-other': r.usesOther,
        'data-warning': r.warning,
        'data-reset': r.reset,
        'data-input-label': r.inputLabel,
        'data-copied': t.copied,
        'data-already-copied': t.alreadyCopied,
    };
}
