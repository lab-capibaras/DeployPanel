const Docker = require('dockerode');
const git = require('simple-git')();
const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { exec } = require('child_process');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const pino = require('pino');

const logger = pino({
    level: 'info',
    transport: {
        target: 'pino-pretty',
        options: { colorize: true, translateTime: 'SYS:standard' }
    }
});

// Cloudflare envía la IP real en el header CF-Connecting-IP
const getIP = (req) =>
    req.headers['cf-connecting-ip'] ||
    req.headers['x-forwarded-for']?.split(',')[0] ||
    req.socket.remoteAddress;

const app = express();
app.set('trust proxy', 1); // Trust first proxy (Traefik/Cloudflare)
const docker = new Docker({ socketPath: '/var/run/docker.sock' });

// Un ZIP siempre empieza con PK (0x50 0x4B 0x03 0x04)
const isValidZip = (buffer) => {
    return (
        buffer.length >= 4 &&
        buffer[0] === 0x50 &&
        buffer[1] === 0x4B &&
        buffer[2] === 0x03 &&
        buffer[3] === 0x04
    );
};

// Multer: guarda el zip en memoria para procesarlo con adm-zip
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 200 * 1024 * 1024 }, // 200 MB máximo
    fileFilter: (req, file, cb) => {
        if (file.mimetype === 'application/zip' || file.originalname.endsWith('.zip')) {
            cb(null, true);
        } else {
            cb(new Error('Solo se aceptan archivos .zip'), false);
        }
    },
});

// rawBody: la firma de los webhooks de GitHub se calcula sobre los bytes exactos recibidos
const keepRawBody = (req, _res, buf) => { req.rawBody = buf; };
app.use(express.json({ limit: '1mb', verify: keepRawBody })); // una pizarra grande pasa el default de 100 KB
app.use(express.urlencoded({ extended: true, verify: keepRawBody }));
app.use(express.static('public'));
app.use(cookieParser());
app.use(cors({
    origin: 'https://stardest.com',
    credentials: true
}));

// Limiter para autenticación: solo cuentan los intentos que fallan
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    skipSuccessfulRequests: true,   // el redirect (302) y el callback exitoso no cuentan
    // Un login fallido también es un 302 (a /login?error=1): sin esto nunca contaría
    requestWasSuccessful: (req, res) => res.statusCode < 400 && !String(res.getHeader('location') || '').includes('error='),
    // Un contador por visitante. ipKeyGenerator agrupa IPv6 por /56 (si no, cada dirección
    // de la misma red sería un visitante distinto) y evita el aviso de express-rate-limit 8.
    keyGenerator: (req) => ipKeyGenerator(req.headers['cf-connecting-ip'] || req.ip),
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiados intentos, espera 15 minutos' }
});

// Limiter general para toda la API — 100 requests por minuto
const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiadas solicitudes, intenta más tarde' }
});

// Auth — más restrictivo
app.use('/auth/google', authLimiter);
app.use('/auth/github', authLimiter);
// /auth/logout sale del limitador

// API general
app.use('/api', apiLimiter);

// ==========================================
// --- AUTENTICACIÓN OAuth ---
// ==========================================
const jwt = require('jsonwebtoken');
const passport   = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const GitHubStrategy = require('passport-github2').Strategy;

app.use(passport.initialize());

// Google
passport.use(new GoogleStrategy({
    clientID:     process.env.GOOGLE_CLIENT_ID || 'dummy',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || 'dummy',
    callbackURL:  process.env.GOOGLE_CALLBACK_URL || 'https://stardest.com/api/auth/google/callback',
}, (accessToken, refreshToken, profile, done) => {
    const user = {
        id:       profile.id,
        name:     profile.displayName,
        email:    profile.emails?.[0]?.value,
        avatar:   profile.photos?.[0]?.value,
        provider: 'google',
    };
    return done(null, user);
}));

// GitHub
passport.use(new GitHubStrategy({
    clientID:     process.env.GITHUB_CLIENT_ID || 'dummy',
    clientSecret: process.env.GITHUB_CLIENT_SECRET || 'dummy',
    callbackURL:  process.env.GITHUB_CALLBACK_URL || 'https://stardest.com/api/auth/github/callback',
}, (accessToken, refreshToken, profile, done) => {
    const user = {
        id:       profile.id,
        name:     profile.displayName || profile.username,
        email:    profile.emails?.[0]?.value,
        avatar:   profile.photos?.[0]?.value,
        provider: 'github',
        username: profile.username,
    };
    return done(null, user);
}));

// Rutas OAuth
app.get('/auth/google',
    passport.authenticate('google', { scope: ['profile', 'email'], session: false })
);
app.get('/auth/google/callback',
    passport.authenticate('google', { failureRedirect: `${process.env.FRONTEND_URL || 'https://stardest.com'}/login?error=1`, session: false }),
    (req, res) => {
        const token = jwt.sign(req.user, process.env.JWT_SECRET || process.env.SESSION_SECRET || 'dev-secret', { expiresIn: '7d' });
        res.cookie('auth_token', token, {
            httpOnly: true,
            secure: true,
            sameSite: 'strict',
            maxAge: 7 * 24 * 60 * 60 * 1000
        });
        registerUserLogin(req.user);   // registro de Espacios: buscar usuarios por nickname o correo
        logger.info({
            event: 'login',
            provider: 'google',
            userId: req.user.id,
            email: req.user.email,
            ip: getIP(req)
        }, 'Login exitoso');
        res.redirect(`${process.env.FRONTEND_URL || 'https://stardest.com'}/dashboard`);
    }
);

app.get('/auth/github',
    passport.authenticate('github', { scope: ['user:email'], session: false })
);
app.get('/auth/github/callback',
    passport.authenticate('github', { failureRedirect: `${process.env.FRONTEND_URL || 'https://stardest.com'}/login?error=1`, session: false }),
    (req, res) => {
        const token = jwt.sign(req.user, process.env.JWT_SECRET || process.env.SESSION_SECRET || 'dev-secret', { expiresIn: '7d' });
        res.cookie('auth_token', token, {
            httpOnly: true,
            secure: true,
            sameSite: 'strict',
            maxAge: 7 * 24 * 60 * 60 * 1000
        });
        registerUserLogin(req.user);   // registro de Espacios: buscar usuarios por nickname o correo
        logger.info({
            event: 'login',
            provider: 'github',
            userId: req.user.id,
            email: req.user.email,
            ip: getIP(req)
        }, 'Login exitoso');
        res.redirect(`${process.env.FRONTEND_URL || 'https://stardest.com'}/dashboard`);
    }
);

// Middleware de autenticación centralizado
const requireAuth = (req, res, next) => {
    const token = req.cookies.auth_token;
    if (!token) return res.status(401).json({ error: 'No autorizado' });
    try {
        req.user = jwt.verify(token, process.env.JWT_SECRET || process.env.SESSION_SECRET || 'dev-secret');
        next();
    } catch {
        res.clearCookie('auth_token');
        logger.warn({
            event: 'auth_failed',
            ip: getIP(req),
            path: req.path
        }, 'Token inválido o expirado');
        res.status(401).json({ error: 'Token inválido o expirado' });
    }
};

// Sesión actual
app.get('/auth/me', requireAuth, (req, res) => {
    res.json({ authenticated: true, user: { ...req.user, isAdmin: isAdminUser(req.user) } });
});

// Logout
app.post('/auth/logout', (req, res) => {
    let user;
    try {
        user = jwt.verify(req.cookies.auth_token, process.env.JWT_SECRET || process.env.SESSION_SECRET || 'dev-secret');
    } catch {
        // token inválido o ausente, se ignora para el log
    }

    res.clearCookie('auth_token', {
        httpOnly: true,
        secure: true,
        sameSite: 'strict'
    });

    logger.info({
        event: 'logout',
        userId: user?.id,
        ip: getIP(req)
    }, 'Logout');

    res.json({ ok: true });
});

// POST /github-token — guardar o actualizar el token del usuario
app.post('/github-token', requireAuth, async (req, res) => {
    const userId = req.user.id;
    const { githubToken } = req.body;
    if (!githubToken || typeof githubToken !== 'string' || githubToken.trim().length < 10) {
        return res.status(400).json({ ok: false, error: 'Token de GitHub inválido' });
    }
    try {
        const ghRes = await fetch('https://api.github.com/user', {
            headers: { Authorization: `token ${githubToken.trim()}` }
        });
        if (!ghRes.ok) {
            return res.status(400).json({ ok: false, error: 'El token de GitHub no es válido o no tiene los permisos necesarios' });
        }
        const ghUser = await ghRes.json();
        saveUserToken(userId, githubToken.trim());
        console.log(`[Token] Token de GitHub guardado para userId ${userId} (GitHub: ${ghUser.login})`);
        res.json({ ok: true, githubUsername: ghUser.login });
    } catch (e) {
        saveUserToken(userId, githubToken.trim());
        res.json({ ok: true, githubUsername: null });
    }
});

// GET /github-token/status — verificar si el usuario tiene token guardado
app.get('/github-token/status', requireAuth, (req, res) => {
    const token = getUserToken(req.user.id);
    res.json({ connected: !!token });
});

// DELETE /github-token — eliminar el token del usuario
app.delete('/github-token', requireAuth, (req, res) => {
    deleteUserToken(req.user.id);
    res.json({ ok: true });
});

// ==========================================
// --- SISTEMA DE MEMORIA PARA WEBHOOKS ---
// ==========================================
const DB_FILE = path.join(__dirname, 'deployments.json');

// ==========================================
// --- TOKENS DE GITHUB POR USUARIO ---
// ==========================================
const TOKENS_FILE = path.join(process.env.DEPLOYS_DIR || path.join(__dirname, '..', '..'), 'user_tokens.json');
const ENCRYPTION_KEY = crypto.createHash('sha256').update(process.env.SESSION_SECRET || 'dev-secret').digest();

function encryptToken(plaintext) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptToken(ciphertext) {
    const [ivHex, tagHex, encryptedHex] = ciphertext.split(':');
    const iv = Buffer.from(ivHex, 'hex');
    const tag = Buffer.from(tagHex, 'hex');
    const encrypted = Buffer.from(encryptedHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

function saveUserToken(userId, token) {
    let tokens = {};
    if (fs.existsSync(TOKENS_FILE)) {
        try { tokens = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8')); } catch (e) {}
    }
    tokens[userId] = encryptToken(token);
    fs.writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2), { mode: 0o600 });
}

function getUserToken(userId) {
    if (!userId || !fs.existsSync(TOKENS_FILE)) return null;
    try {
        const tokens = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8'));
        if (!tokens[userId]) return null;
        return decryptToken(tokens[userId]);
    } catch (e) {
        console.warn('[Token] Error descifrando token:', e.message);
        return null;
    }
}

function deleteUserToken(userId) {
    if (!fs.existsSync(TOKENS_FILE)) return;
    try {
        const tokens = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8'));
        delete tokens[userId];
        fs.writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2), { mode: 0o600 });
    } catch (e) {}
}

// ==========================================
// --- DOMINIOS PERSONALIZADOS POR DEPLOY ---
// ==========================================
const CUSTOM_DOMAINS_FILE = path.join(process.env.DEPLOYS_DIR || path.join(__dirname, '..', '..'), 'custom_domains.json');

function readCustomDomains() {
    if (!fs.existsSync(CUSTOM_DOMAINS_FILE)) return {};
    try { return JSON.parse(fs.readFileSync(CUSTOM_DOMAINS_FILE, 'utf8')); } catch (e) { return {}; }
}

function writeCustomDomains(data) {
    fs.writeFileSync(CUSTOM_DOMAINS_FILE, JSON.stringify(data, null, 2));
}

function normalizeUrl(url) {
    return String(url || '').trim()
        .replace(/\/+$/, '')
        .replace(/\.git$/, '')
        .replace(/\/+$/, '')
        .toLowerCase();
}

function saveDeployment(repoUrl, branch, subdomain) {
    let db = {};
    if (fs.existsSync(DB_FILE)) {
        try {
            db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        } catch (e) {
            console.error("Error leyendo DB_FILE:", e.message);
            db = {};
        }
    }
    const key = `${normalizeUrl(repoUrl)}#${branch}`;
    db[key] = subdomain;
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
    console.log(`[DB] Registro guardado: ${key} -> ${subdomain}`);
}

// ==========================================
// --- DETECCIÓN Y PROVISIÓN DE BASE DE DATOS ---
// ==========================================
function detectDatabase(repoPath) {
    const filesToCheck = [
        path.join(repoPath, '.env.example'),
        path.join(repoPath, '.env.sample'),
        path.join(repoPath, 'docker-compose.yml'),
        path.join(repoPath, 'docker-compose.yaml'),
        path.join(repoPath, 'railway.toml'),
        path.join(repoPath, 'railway.json'),
    ];

    let content = '';
    for (const f of filesToCheck) {
        if (fs.existsSync(f)) {
            content += fs.readFileSync(f, 'utf8').toLowerCase();
        }
    }

    const pkgPath = path.join(repoPath, 'package.json');
    if (fs.existsSync(pkgPath)) {
        try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
            const mysqlDeps = ['mysql', 'mysql2'];
            const pgDeps = ['pg', 'pg-pool', 'postgres'];
            if (mysqlDeps.some(d => deps.includes(d))) content += ' mysql';
            if (pgDeps.some(d => deps.includes(d))) content += ' postgres';
        } catch (e) {
            console.warn('[DB] No se pudo leer package.json para detección de DB:', e.message);
        }
    }

    const reqPath = path.join(repoPath, 'requirements.txt');
    if (fs.existsSync(reqPath)) {
        const req = fs.readFileSync(reqPath, 'utf8').toLowerCase();
        if (req.includes('mysqlclient') || req.includes('pymysql') || req.includes('mysql')) content += ' mysql';
        if (req.includes('psycopg') || req.includes('asyncpg') || req.includes('postgres')) content += ' postgres';
    }

    // Servidores Dart: solo drivers específicos (señales ambiguas no cuentan)
    const dartPub = readPubspec(repoPath);
    if (dartPub && !dartPub.dependencies?.flutter) {   // una app Flutter no usa drivers de servidor
        const dartDeps = Object.keys({ ...dartPub.dependencies, ...dartPub.dev_dependencies });
        if (dartDeps.some(d => ['postgres', 'postgres_pool', 'drift_postgres'].includes(d))) content += ' postgres';
        if (dartDeps.some(d => ['mysql1', 'mysql_client', 'mysql'].includes(d))) content += ' mysql';
    }

    const phpFiles = ['config/db.php', 'config/database.php', 'app/config/database.php'];
    for (const phpFile of phpFiles) {
        const phpPath = path.join(repoPath, phpFile);
        if (fs.existsSync(phpPath)) {
            const phpContent = fs.readFileSync(phpPath, 'utf8').toLowerCase();
            if (phpContent.includes('mysql')) content += ' mysql';
            if (phpContent.includes('pgsql') || phpContent.includes('postgres')) content += ' postgres';
        }
    }

    // PHP plano (sin Composer, sin Dockerfile): el Dockerfile generado para este caso
    // solo instala las extensiones mysqli/pdo_mysql, así que aquí solo se detecta mysql.
    const plainPhpFiles = fs.readdirSync(repoPath).filter(f => f.endsWith('.php'));
    for (const f of plainPhpFiles) {
        const phpContent = fs.readFileSync(path.join(repoPath, f), 'utf8').toLowerCase();
        if (phpContent.includes('mysqli') || phpContent.includes('pdo_mysql') || phpContent.includes('mysql_connect')) {
            content += ' mysql';
        }
    }

    if (content.includes('mysql') || content.includes('mariadb') ||
        content.includes('mysqlhost') || content.includes('mysqldatabase')) {
        return 'mysql';
    }
    if (content.includes('postgres') || content.includes('postgresql') ||
        content.includes('pghost') || content.includes('database_url')) {
        return 'postgres';
    }
    return null;
}

function findSqlFiles(repoPath) {
    const priorityPatterns = [
        /schema\.sql$/i,
        /init\.sql$/i,
        /create\.sql$/i,
        /structure\.sql$/i,
        /migration.*\.sql$/i,
        /migrate.*\.sql$/i,
        /.*\.sql$/i,
    ];

    const searchDirs = [
        repoPath,
        path.join(repoPath, 'database'),
        path.join(repoPath, 'db'),
        path.join(repoPath, 'sql'),
        path.join(repoPath, 'migrations'),
        path.join(repoPath, 'migrate'),
        path.join(repoPath, 'schema'),
    ];

    const found = new Set();
    for (const dir of searchDirs) {
        if (!fs.existsSync(dir)) continue;
        try {
            for (const file of fs.readdirSync(dir)) {
                if (!file.endsWith('.sql')) continue;
                found.add(path.join(dir, file));
            }
        } catch (e) {}
    }

    return Array.from(found).sort((a, b) => {
        const aName = path.basename(a).toLowerCase();
        const bName = path.basename(b).toLowerCase();
        for (let i = 0; i < priorityPatterns.length; i++) {
            const aMatch = priorityPatterns[i].test(aName);
            const bMatch = priorityPatterns[i].test(bName);
            if (aMatch && !bMatch) return -1;
            if (!aMatch && bMatch) return 1;
        }
        return aName.localeCompare(bName);
    });
}

async function importSqlFiles(sqlFiles, dbCredentials) {
    if (sqlFiles.length === 0) {
        console.log('[DB] No se encontraron archivos SQL para importar.');
        return;
    }

    console.log(`[DB] Importando ${sqlFiles.length} archivo(s) SQL...`);

    for (const sqlFile of sqlFiles) {
        const fileName = path.basename(sqlFile);
        console.log(`[DB] Importando: ${fileName}`);
        try {
            const sqlContent = fs.readFileSync(sqlFile, 'utf8');

            if (dbCredentials.dbType === 'mysql') {
                const execInstance = await docker.getContainer(dbCredentials.containerName).exec({
                    Cmd: ['mysql', `-u${dbCredentials.dbUser}`, `-p${dbCredentials.dbPassword}`, '--force', dbCredentials.dbName],
                    AttachStdin: true, AttachStdout: true, AttachStderr: true,
                });
                await new Promise((resolve, reject) => {
                    execInstance.start({ hijack: true, stdin: true }, (err, stream) => {
                        if (err) return reject(err);
                        stream.write(sqlContent);
                        stream.end();
                        stream.on('end', resolve);
                        stream.on('error', reject);
                        setTimeout(resolve, 10000);
                    });
                });
            } else {
                const execInstance = await docker.getContainer(dbCredentials.containerName).exec({
                    Cmd: ['psql', `-U${dbCredentials.dbUser}`, `-d${dbCredentials.dbName}`],
                    AttachStdin: true, AttachStdout: true, AttachStderr: true,
                    Env: [`PGPASSWORD=${dbCredentials.dbPassword}`],
                });
                await new Promise((resolve, reject) => {
                    execInstance.start({ hijack: true, stdin: true }, (err, stream) => {
                        if (err) return reject(err);
                        stream.write(sqlContent);
                        stream.end();
                        stream.on('end', resolve);
                        stream.on('error', reject);
                        setTimeout(resolve, 10000);
                    });
                });
            }

            console.log(`[DB] ✓ ${fileName} importado`);
        } catch (err) {
            console.warn(`[DB] Warning al importar ${fileName}: ${err.message}`);
        }
    }

    console.log('[DB] Importación SQL completada.');
}

async function provisionDatabase(subdomain, dbType, repoPath, userId = 'anonymous', logSub = subdomain) {
    const crypto = require('crypto');
    const containerName = `db-${subdomain}`;
    const dataPath = DB_DATA_PATHS[dbType === 'mysql' ? 'mysql' : 'postgres'];
    const fixedVolume = dbVolumeName(userId, subdomain);
    const port = dbType === 'mysql' ? '3306' : '5432';
    const credsFrom = (m) => ({
        containerName, dbType,
        dbName: m.name, dbUser: m.user, dbPassword: m.password,
        dbHost: containerName, dbPort: port,
        adminerUrl: `https://db-${subdomain}.stardest.com`,
    });

    const containers = await docker.listContainers({ all: true });
    const existing = containers.find(c => c.Names.includes(`/${containerName}`));
    if (existing) {
        // La base se reutiliza siempre: no se recrea en cada deploy
        const labels = existing.Labels || {};
        const meta = {
            type: labels['db.type'] || dbType,
            name: labels['db.name'], user: labels['db.user'], password: labels['db.password'],
            volume: fixedVolume,
        };
        const onFixedVolume = (existing.Mounts || []).some(m => m.Name === fixedVolume);
        if (onFixedVolume && meta.password) setDbMeta(subdomain, userId, meta);   // por si hay que recrearla
        if (!onFixedVolume) {
            deployLog(logSub, 'info', `⚠ La base ${containerName} guarda sus datos en un volumen anónimo: si su contenedor se recrea, `
                + 'los datos quedan en un volumen huérfano. Migra la base a un volumen fijo (ver "Almacenamiento").');
        }
        if (existing.State === 'running') {
            console.log(`[DB] ${containerName} ya existe y está corriendo, reutilizando...`);
            return credsFrom(meta);
        }
        try {
            await docker.getContainer(existing.Id).start();
            console.log(`[DB] ${containerName} estaba detenida (${existing.State}); se volvió a iniciar`);
            return credsFrom(meta);
        } catch (e) {
            if (!onFixedVolume) {
                // No se toca automáticamente: recrearla dejaría sus datos en el volumen anónimo
                throw new Error(`La base ${containerName} no arranca (${e.message}) y usa un volumen anónimo. `
                    + 'Hay que migrarla a mano antes de recrearla.');
            }
            console.warn(`[DB] ${containerName} no arranca (${e.message}); se recrea con el mismo volumen`);
            await docker.getContainer(existing.Id).remove({ force: true });   // sin v: el volumen se conserva
        }
    }

    // Volumen con nombre fijo: si ya existía, trae los datos y las credenciales con que se creó
    const { created: freshVolume } = await ensureVolume(fixedVolume, volumeLabels(userId, subdomain, dataPath, 'database'));
    let meta = freshVolume ? null : getDbMeta(subdomain, userId);
    if (!freshVolume && !meta) {
        throw new Error(`El volumen ${fixedVolume} de la base ya existe pero no se encontraron sus credenciales. `
            + 'Revísalo en la Console (Volúmenes) antes de redesplegar.');
    }
    if (!meta) {
        meta = {
            type: dbType,
            name: `db_${subdomain}`.replace(/-/g, '_'),
            user: `user_${subdomain}`.replace(/-/g, '_').substring(0, 16),
            password: crypto.randomBytes(12).toString('hex'),
            volume: fixedVolume,
        };
    }
    setDbMeta(subdomain, userId, meta);
    const dbName = meta.name, dbUser = meta.user, dbPassword = meta.password;

    console.log(`[DB] Provisionando ${dbType} para ${subdomain} (volumen ${fixedVolume}${freshVolume ? ', nuevo' : ', existente'})...`);
    const volumeMount = { Mounts: [{ Type: 'volume', Source: fixedVolume, Target: dataPath }] };

    let dbContainer;
    if (dbType === 'mysql') {
        dbContainer = await docker.createContainer({
            Image: 'mysql:8',
            name: containerName,
            Env: [
                `MYSQL_ROOT_PASSWORD=${dbPassword}root`,
                `MYSQL_DATABASE=${dbName}`,
                `MYSQL_USER=${dbUser}`,
                `MYSQL_PASSWORD=${dbPassword}`,
            ],
            Labels: {
                'db.type':      'mysql',
                'db.name':      dbName,
                'db.user':      dbUser,
                'db.password':  dbPassword,
                'db.subdomain': subdomain,
            },
            HostConfig: {
                NetworkMode:   'deploys_internal_network',
                RestartPolicy: { Name: 'always' },
                ...volumeMount,
            }
        });
    } else {
        dbContainer = await docker.createContainer({
            Image: 'postgres:16-alpine',
            name: containerName,
            Env: [
                `POSTGRES_DB=${dbName}`,
                `POSTGRES_USER=${dbUser}`,
                `POSTGRES_PASSWORD=${dbPassword}`,
            ],
            Labels: {
                'db.type':      'postgres',
                'db.name':      dbName,
                'db.user':      dbUser,
                'db.password':  dbPassword,
                'db.subdomain': subdomain,
            },
            HostConfig: {
                NetworkMode:   'deploys_internal_network',
                RestartPolicy: { Name: 'always' },
                ...volumeMount,
            }
        });
    }

    await dbContainer.start();
    console.log(`[DB] ${dbType} iniciado: ${containerName}`);

    await new Promise(resolve => setTimeout(resolve, Number(process.env.DB_START_WAIT_MS) || (dbType === 'mysql' ? 15000 : 8000)));

    // Crear contenedor Adminer para administración web
    const adminerContainerName = `adminer-${subdomain}`;
    const existingAdminer = (await docker.listContainers({ all: true }))
        .find(c => c.Names.includes(`/${adminerContainerName}`));

    if (!existingAdminer) {
        console.log(`[DB] Creando Adminer para ${subdomain}...`);
        const adminerContainer = await docker.createContainer({
            Image: 'adminer:latest',
            name: adminerContainerName,
            Env: [
                `ADMINER_DEFAULT_SERVER=${containerName}`,
            ],
            Labels: {
                "traefik.enable": "true",
                [`traefik.http.routers.${adminerContainerName}.rule`]: `Host(\`db-${subdomain}.stardest.com\`)`,
                [`traefik.http.routers.${adminerContainerName}.entrypoints`]: "web",
                [`traefik.http.services.${adminerContainerName}.loadbalancer.server.port`]: "8080",
                "db.subdomain": subdomain,
                "adminer.for": subdomain,
            },
            HostConfig: {
                NetworkMode: 'deploys_internal_network',
                RestartPolicy: { Name: 'always' },
            }
        });
        await adminerContainer.start();
        console.log(`[DB] Adminer disponible en: https://db-${subdomain}.stardest.com`);
    } else {
        console.log(`[DB] Adminer ya existe para ${subdomain}, reutilizando...`);
    }

    const credentials = {
        containerName,
        dbType,
        dbName,
        dbUser,
        dbPassword,
        dbHost: containerName,
        dbPort: dbType === 'mysql' ? '3306' : '5432',
        adminerUrl: `https://db-${subdomain}.stardest.com`,
    };

    // Importar SQL solo con el volumen recién creado: uno que ya tenía datos no se vuelve a sembrar
    const sqlFiles = freshVolume ? findSqlFiles(repoPath) : [];
    if (sqlFiles.length > 0) {
        console.log(`[DB] Archivos SQL encontrados: ${sqlFiles.map(f => path.basename(f)).join(', ')}`);
        await importSqlFiles(sqlFiles, credentials);
    } else {
        console.log(freshVolume ? '[DB] No se encontraron archivos SQL en el repo.' : '[DB] El volumen ya tenía datos: no se importan .sql');
    }

    return credentials;
}

// ==========================================
// --- DETECCIÓN DE PUERTO ---
// ==========================================
function detectPort(repoPath, compose = null) {
    // 1. Dockerfile EXPOSE / ENV PORT
    const dockerfilePath = path.join(repoPath, 'Dockerfile');
    if (fs.existsSync(dockerfilePath)) {
        const content = fs.readFileSync(dockerfilePath, 'utf8');
        const exposeMatch = content.match(/^EXPOSE\s+(\d+)/m);
        if (exposeMatch) {
            console.log(`[Port] Detectado en Dockerfile EXPOSE: ${exposeMatch[1]}`);
            return exposeMatch[1];
        }
        const envPortMatch = content.match(/ENV\s+PORT[=\s]+(\d+)/);
        if (envPortMatch) {
            console.log(`[Port] Detectado en Dockerfile ENV PORT: ${envPortMatch[1]}`);
            return envPortMatch[1];
        }
    }

    // 2. .env.example / .env.sample / .env.defaults
    for (const envFile of ['.env.example', '.env.sample', '.env.defaults']) {
        const envPath = path.join(repoPath, envFile);
        if (fs.existsSync(envPath)) {
            const match = fs.readFileSync(envPath, 'utf8').match(/^PORT\s*=\s*(\d+)/m);
            if (match) {
                console.log(`[Port] Detectado en ${envFile}: ${match[1]}`);
                return match[1];
            }
        }
    }

    // 3. package.json scripts.start --port / -p
    const pkgPath = path.join(repoPath, 'package.json');
    if (fs.existsSync(pkgPath)) {
        try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            const startScript = pkg.scripts?.start || '';
            const portMatch = startScript.match(/--port[=\s]+(\d+)|-p\s+(\d+)/);
            if (portMatch) {
                const port = portMatch[1] || portMatch[2];
                console.log(`[Port] Detectado en package.json scripts.start: ${port}`);
                return port;
            }
        } catch (e) {}
    }

    // 4. nginx.conf listen
    for (const nginxFile of ['nginx.conf', 'docker/nginx.conf', 'config/nginx.conf']) {
        const nginxPath = path.join(repoPath, nginxFile);
        if (fs.existsSync(nginxPath)) {
            const listenMatch = fs.readFileSync(nginxPath, 'utf8').match(/listen\s+(\d+)/);
            if (listenMatch && listenMatch[1] !== '80' && listenMatch[1] !== '443') {
                console.log(`[Port] Detectado en ${nginxFile}: ${listenMatch[1]}`);
                return listenMatch[1];
            }
        }
    }

    // 5. ports del compose — el ya validado por readRepoCompose (si no sirve, no se lee).
    //    Primer mapeo "host:contenedor" de un servicio que no sea BD/infra.
    if (compose) {
        for (const [name, svc] of Object.entries(compose.services)) {
            if (isInfraService(name, svc) || !Array.isArray(svc.ports)) continue;
            for (const p of svc.ports) {
                const target = typeof p === 'object' && p ? p.target
                    : String(p).includes(':') ? String(p).split(':').pop().split('/')[0] : null;
                if (target && /^\d+$/.test(String(target))) {
                    console.log(`[Port] Detectado en el compose (servicio ${name}): ${target}`);
                    return String(target);
                }
            }
        }
    }

    return null;
}

// ==========================================
// --- SOPORTE PARA MONOREPOS (docker-compose.yml en la raíz) ---
// ==========================================
const yaml = require('js-yaml');

const COMPOSE_NAMES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

function findComposeFile(repoPath) {
    return COMPOSE_NAMES.find(name => fs.existsSync(path.join(repoPath, name))) || null;
}

/**
 * Valida el texto de un compose. Nunca lanza: devuelve { ok: true, services, doc } o
 * { ok: false, reason }. No repara nada (ni adivina servicios ni indentación): un compose
 * vacío, de solo comentarios, sin "services:" o mal indentado antes acababa en
 * "Cannot read properties of null (reading 'services')" a mitad del deploy.
 */
function loadCompose(raw, name = 'docker-compose.yml') {
    if (typeof raw !== 'string' || raw.trim() === '') {
        return { ok: false, reason: `${name} está vacío` };
    }
    const text = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw; // quitar BOM

    let doc;
    try {
        doc = yaml.load(text);
    } catch (e) {
        // js-yaml lanza con un archivo de solo comentarios: eso no es YAML roto
        if (!/input is empty/.test(e.reason || e.message)) {
            const where = e.mark ? ` en ${name} (línea ${e.mark.line + 1})` : ` en ${name}`;
            return { ok: false, reason: `YAML inválido${where}: ${e.reason || e.message}` };
        }
    }

    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        return { ok: false, reason: `${name} no contiene una estructura válida (solo comentarios o vacío)` };
    }

    // Un servicio declarado sin cuerpo ("web:") llega como null: se descarta
    const rawServices = doc.services;
    const services = rawServices && typeof rawServices === 'object' && !Array.isArray(rawServices)
        ? Object.fromEntries(Object.entries(rawServices).filter(([, svc]) => svc && typeof svc === 'object' && !Array.isArray(svc)))
        : {};
    if (Object.keys(services).length === 0) {
        return { ok: false, reason: `${name} no define la clave "services"` };
    }
    return { ok: true, services, doc: { ...doc, services } };
}

// Única lectura del compose del repo. { file, compose, reason }: compose es null si no hay
// archivo o no sirve (reason dice por qué); en ese caso se sigue con la detección por stack.
function readRepoCompose(repoPath) {
    const file = findComposeFile(repoPath);
    if (!file) return { file: null, compose: null, reason: null };
    let raw;
    try {
        raw = fs.readFileSync(path.join(repoPath, file), 'utf8');
    } catch (e) {
        return { file, compose: null, reason: `no se pudo leer ${file}: ${e.message}` };
    }
    const result = loadCompose(raw, file);
    return result.ok
        ? { file, compose: result.doc, reason: null }
        : { file, compose: null, reason: result.reason };
}

// ==========================================
// --- DIRECTORIO RAÍZ (qué carpeta del repo se despliega, como en Vercel) ---
// ==========================================
// rootDir viaja así: formulario → POST /deploy → etiqueta deploy.rootDir del contenedor →
// Redeploy y webhook. null = deploy anterior a esta función (sin etiqueta): se mantiene la
// detección automática de siempre, donde una subcarpeta con Dockerfile gana a la raíz.

function normalizeRootDir(input) {
    let p = String(input ?? '.').trim().replace(/\\/g, '/');
    p = p.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
    if (p === '' || p === '.') return '.';
    if (p.length > 200) throw new Error('Directorio raíz inválido (demasiado largo)');
    if (!/^[a-zA-Z0-9._\-/]+$/.test(p)) throw new Error('Directorio raíz inválido (caracteres no permitidos)');
    if (p.startsWith('/') || p.split('/').includes('..')) throw new Error('Directorio raíz inválido');
    const normalized = path.posix.normalize(p);
    return normalized === '' ? '.' : normalized;
}

// Carpeta real dentro del clon; un symlink del repo no puede sacarla fuera de él
function resolveAppDir(repoDir, rootDir) {
    const realRepo = fs.realpathSync(repoDir);
    if (rootDir === '.') return realRepo;
    const appDir = path.resolve(realRepo, rootDir);
    if (!fs.existsSync(appDir)) throw new Error(`La carpeta "${rootDir}" no existe en el repo`);
    const realApp = fs.realpathSync(appDir);
    if (realApp !== realRepo && !realApp.startsWith(realRepo + path.sep)) {
        throw new Error('Directorio raíz fuera del repositorio');
    }
    if (!fs.statSync(realApp).isDirectory()) throw new Error(`"${rootDir}" no es una carpeta`);
    return realApp;
}

// Archivos que hacen de una carpeta una app desplegable (los mismos que usa /deploy/inspect)
const ROOT_DIR_MARKERS = ['Dockerfile', 'package.json', 'requirements.txt', 'pyproject.toml', 'pubspec.yaml', 'pom.xml', 'index.html'];

function readPackageJson(dir) {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return null; }
}

// ¿La carpeta es una app por sí misma? Un package.json con "workspaces" es la raíz de un
// monorepo, no una app: ahí siguen mandando las subcarpetas (modo doble).
function dirIsProject(dir) {
    return ROOT_DIR_MARKERS.some(f => {
        if (!fs.existsSync(path.join(dir, f))) return false;
        return f !== 'package.json' || !readPackageJson(dir)?.workspaces;
    });
}

// Subcarpetas directas que también son apps (solo para avisarlo en el log; no escribe nada)
function findOrphanCandidates(dir) {
    try {
        return fs.readdirSync(dir, { withFileTypes: true })
            .filter(e => e.isDirectory() && !IGNORED_DIRS.has(e.name.toLowerCase()) && !e.name.startsWith('.'))
            .map(e => e.name)
            .filter(name => dirIsProject(path.join(dir, name)))
            .sort();
    } catch { return []; }
}

// Solo informativo: StarDest no levanta todos los servicios del compose
function composeServicesNotice(compose) {
    const names = Object.keys(compose.services);
    const hasInfra = names.some(n => isInfraService(n, compose.services[n]));
    if (names.length < 2 && !hasInfra) return null;
    return `ℹ Este repo define varios servicios (${names.join(', ')}). StarDest despliega la app (o frontend + backend) `
        + 'y, si la necesita, crea su propia base de datos; el resto de servicios del compose no se levanta.';
}

const INFRA_IMAGE_PATTERNS = [
    'mysql', 'mariadb', 'postgres', 'postgresql', 'mongo', 'redis',
    'phpmyadmin', 'adminer', 'pgadmin', 'mailhog', 'rabbitmq',
    'elasticsearch', 'memcached', 'nginx-proxy', 'traefik',
];

function isInfraService(serviceName, serviceConfig) {
    const image = (serviceConfig.image || '').toLowerCase();
    const name = serviceName.toLowerCase();
    return INFRA_IMAGE_PATTERNS.some(pattern => image.includes(pattern) || name.includes(pattern));
}

function findAppServices(compose) {
    if (!compose || !compose.services) return [];

    const services = compose.services;
    const appServices = [];

    for (const name of Object.keys(services)) {
        const svc = services[name];
        if (svc.build && !isInfraService(name, svc)) {
            appServices.push({ name, config: svc });
        }
    }

    return appServices;
}

function classifyService(serviceName, serviceConfig, dockerfileContent) {
    const name = serviceName.toLowerCase();

    // 1. Por nombre del servicio
    if (/front|client|web|ui|app$/i.test(name)) return 'frontend';
    if (/back|api|server/i.test(name)) return 'backend';

    // 2. Por imagen base del Dockerfile, si se pudo leer
    if (dockerfileContent) {
        if (/flutter build web/.test(dockerfileContent)) return 'frontend';
        const content = dockerfileContent.toLowerCase();
        if (/from\s+(node|nginx)/.test(content) && /(vite|react|vue|npm run build|next)/.test(content)) {
            return 'frontend';
        }
        if (/from\s+(php|python|.*-slim)/.test(content)) {
            return 'backend';
        }
    }

    return 'unknown';
}

const IGNORED_DIRS = new Set([
    'node_modules', '.git', '.github', 'database', 'db', 'sql',
    'migrations', 'docs', 'scripts', '.vscode', '.idea', 'dist', 'build',
]);

function getComposeBuildContexts(compose) {
    const contexts = new Set();
    if (!compose || !compose.services) return contexts;

    for (const name of Object.keys(compose.services)) {
        const svc = compose.services[name];
        if (svc.build) {
            const ctx = typeof svc.build === 'string' ? svc.build : (svc.build.context || '.');
            contexts.add(path.normalize(ctx).replace(/^\.\//, ''));
        }
    }
    return contexts;
}

function detectViteLikePackage(dirPath) {
    const pkgPath = path.join(dirPath, 'package.json');
    if (!fs.existsSync(pkgPath)) return false;

    try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const deps = { ...pkg.dependencies, ...pkg.devDependencies };
        return !!(deps.vite || deps.react || deps['react-dom'] || deps.next || deps.vue);
    } catch (e) {
        return false;
    }
}

function generateFrontendDockerfile(dirPath) {
    const dockerfileContent = `FROM node:20-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm install --legacy-peer-deps
COPY . .
RUN chmod -R +x node_modules/.bin
${BUILD_ENV_MARKER}
RUN npm run build

FROM nginx:alpine
RUN echo 'server { listen 3000; location / { root /usr/share/nginx/html; index index.html; try_files $uri $uri/ /index.html; } }' > /etc/nginx/conf.d/default.conf
COPY --from=builder /app/dist /usr/share/nginx/html
EXPOSE 3000
`;

    const dockerfilePath = path.join(dirPath, 'Dockerfile');
    fs.writeFileSync(dockerfilePath, dockerfileContent);
    console.log(`[Compose] Dockerfile auto-generado para frontend Vite/React/Next en ${path.basename(dirPath)}/`);
    return dockerfilePath;
}

function findOrphanServiceDirs(repoPath, compose) {
    const usedContexts = getComposeBuildContexts(compose);
    const orphans = [];
    // Si la raíz ya es un proyecto Dart/Flutter, sus subcarpetas Flutter (p. ej. example/
    // de un paquete) no son servicios: se desplegaría eso en lugar de la app principal.
    const rootIsDart = !!readPubspec(repoPath);

    let entries;
    try {
        entries = fs.readdirSync(repoPath, { withFileTypes: true });
    } catch (e) {
        return orphans;
    }

    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dirName = entry.name;

        if (IGNORED_DIRS.has(dirName.toLowerCase())) continue;
        if (usedContexts.has(dirName)) continue;

        const dirFullPath = path.join(repoPath, dirName);
        let dockerfilePath = path.join(dirFullPath, 'Dockerfile');

        if (fs.existsSync(dockerfilePath)) {
            orphans.push({ dirName, dockerfilePath });
            console.log(`[Compose] Carpeta huérfana con Dockerfile encontrada: ${dirName}/`);
            continue;
        }

        // No tiene Dockerfile — ¿frontend Flutter sin contenerizar?
        if (!rootIsDart) {
            const dart = detectDartProject(dirFullPath);
            if (dart?.kind === 'flutter' && fs.existsSync(path.join(dirFullPath, 'lib', 'main.dart'))) {
                dockerfilePath = writeFlutterWebDockerfile(dirFullPath, detectFlutterVersion(dirFullPath));
                orphans.push({ dirName, dockerfilePath });
                continue;
            }
        }

        // No tiene Dockerfile — verificar si es un proyecto Vite/React/Next sin contenerizar
        if (detectViteLikePackage(dirFullPath)) {
            dockerfilePath = generateFrontendDockerfile(dirFullPath);
            orphans.push({ dirName, dockerfilePath });
            continue;
        }

        // No es candidato válido (ni tiene Dockerfile ni es un proyecto frontend reconocible)
    }

    return orphans;
}

function detectPortFromDockerfile(dockerfilePath) {
    if (!fs.existsSync(dockerfilePath)) return null;
    const content = fs.readFileSync(dockerfilePath, 'utf8');
    const match = content.match(/^EXPOSE\s+(\d+)/m);
    return match ? match[1] : null;
}

// skipOrphans: la carpeta elegida ya es una app; sus subcarpetas con Dockerfile no se toman
// en su lugar (lo que pasaba con index.html en la raíz + backend/: salía el backend)
function resolveMultiServiceDeploy(repoPath, compose, { skipOrphans = false } = {}) {
    const appServices = findAppServices(compose);

    // Clasificar los servicios que sí están en el compose
    const classified = appServices.map(svc => {
        const buildConfig = svc.config.build;
        const buildContext = typeof buildConfig === 'string' ? buildConfig : (buildConfig.context || '.');
        const dockerfileRelative = typeof buildConfig === 'object' ? (buildConfig.dockerfile || 'Dockerfile') : 'Dockerfile';
        const absoluteContext = path.join(repoPath, buildContext);
        const absoluteDockerfile = path.join(absoluteContext, dockerfileRelative);

        let dockerfileContent = null;
        if (fs.existsSync(absoluteDockerfile)) {
            dockerfileContent = fs.readFileSync(absoluteDockerfile, 'utf8');
        }

        return {
            name: svc.name,
            config: svc.config,
            role: classifyService(svc.name, svc.config, dockerfileContent),
            buildContext: absoluteContext,
            dockerfilePath: absoluteDockerfile,
            port: resolveAppServicePort(svc.config),
            fromCompose: true,
        };
    });

    // Buscar carpetas huérfanas con Dockerfile que no estén en el compose
    const orphanDirs = skipOrphans ? [] : findOrphanServiceDirs(repoPath, compose);
    for (const orphan of orphanDirs) {
        const dockerfileContent = fs.readFileSync(orphan.dockerfilePath, 'utf8');
        const role = classifyService(orphan.dirName, {}, dockerfileContent);

        classified.push({
            name: orphan.dirName,
            config: {}, // no tiene environment/ports definidos en compose
            role,
            buildContext: path.join(repoPath, orphan.dirName),
            dockerfilePath: orphan.dockerfilePath,
            port: detectPortFromDockerfile(orphan.dockerfilePath),
            fromCompose: false,
        });
    }

    if (classified.length === 0) return null;

    if (classified.length === 1) {
        return { mode: 'single', services: [classified[0]] };
    }

    const backend = classified.find(s => s.role === 'backend');
    const frontend = classified.find(s => s.role === 'frontend');

    if (backend && frontend) {
        console.log(`[Compose] Doble servicio detectado: backend="${backend.name}" (${backend.fromCompose ? 'compose' : 'huérfano'}), frontend="${frontend.name}" (${frontend.fromCompose ? 'compose' : 'huérfano'})`);
        // Los servicios del compose viajan con el plan: deployDualService no vuelve a leer el archivo
        return { mode: 'dual', backend, frontend, composeServices: compose?.services || {} };
    }

    console.warn('[Compose] Múltiples servicios detectados pero no se pudo clasificar frontend/backend claramente. Usando el primero del compose.');
    const fallback = classified.find(s => s.fromCompose) || classified[0];
    return { mode: 'single', services: [fallback] };
}

function resolveAppServicePort(serviceConfig) {
    if (!serviceConfig.ports || serviceConfig.ports.length === 0) return null;

    for (const portEntry of serviceConfig.ports) {
        // Formatos posibles: "8080:80", "80", { target: 80, published: 8080 }
        if (typeof portEntry === 'string') {
            const parts = portEntry.split(':');
            const containerPort = parts.length > 1 ? parts[1] : parts[0];
            const cleanPort = containerPort.replace(/\/(tcp|udp)$/, '');
            if (cleanPort && !isNaN(cleanPort)) return cleanPort;
        } else if (typeof portEntry === 'object' && portEntry.target) {
            return portEntry.target.toString();
        }
    }
    return null;
}

function mapAppEnvToDbCredentials(serviceConfig, dbServiceName, dbCredentials) {
    const envOverrides = [];
    const rawEnv = serviceConfig.environment;

    if (!rawEnv) return envOverrides;

    // environment puede ser array ["KEY=value"] o objeto { KEY: value }
    const envEntries = Array.isArray(rawEnv)
        ? rawEnv.map(e => {
              const [key, ...rest] = e.split('=');
              return [key, rest.join('=')];
          })
        : Object.entries(rawEnv);

    for (const [key, value] of envEntries) {
        const valStr = String(value).toLowerCase();
        const keyUpper = key.toUpperCase();

        // Si el valor original apuntaba al nombre del servicio de DB (ej. "db")
        if (dbServiceName && valStr === dbServiceName.toLowerCase()) {
            envOverrides.push(`${key}=${dbCredentials.dbHost}`);
            continue;
        }

        // Mapear por patrón en el nombre de la variable
        if (/HOST$/.test(keyUpper)) {
            envOverrides.push(`${key}=${dbCredentials.dbHost}`);
        } else if (/PORT$/.test(keyUpper) && !/^APP_PORT|^PORT$/.test(keyUpper)) {
            envOverrides.push(`${key}=${dbCredentials.dbPort}`);
        } else if (/(DB_NAME|DATABASE)$/.test(keyUpper)) {
            envOverrides.push(`${key}=${dbCredentials.dbName}`);
        } else if (/(DB_USER|USERNAME|^DB_USER$)/.test(keyUpper) && /USER/.test(keyUpper)) {
            envOverrides.push(`${key}=${dbCredentials.dbUser}`);
        } else if (/(PASS|PASSWORD)$/.test(keyUpper)) {
            envOverrides.push(`${key}=${dbCredentials.dbPassword}`);
        }
        // Si no matchea ningún patrón conocido, no se sobreescribe (se ignora ese env var del compose)
    }

    return envOverrides;
}

function ensureDockerfileCopiesSource(dockerfilePath) {
    let content = fs.readFileSync(dockerfilePath, 'utf8');

    // Si ya existe una línea "COPY . <algo>" (copia del contexto completo), no tocar nada
    const hasFullCopy = /^\s*COPY\s+\.\s+\S+/m.test(content);

    if (hasFullCopy) {
        console.log('[Dockerfile] Ya copia el código fuente, no se modifica.');
        return;
    }

    console.log('[Dockerfile] No copia el código fuente (probablemente depende de volumes). Inyectando COPY . . automáticamente...');

    const lines = content.split('\n');

    // Insertar antes de la primera línea EXPOSE, CMD o ENTRYPOINT
    let insertIndex = lines.findIndex(l => /^\s*(EXPOSE|CMD|ENTRYPOINT)\s+/i.test(l));
    if (insertIndex === -1) insertIndex = lines.length; // si no hay ninguna, al final

    lines.splice(
        insertIndex,
        0,
        '',
        '# Auto-inyectado por StarDest: este Dockerfile dependía de volumes que',
        '# solo existen en desarrollo local. Se copia el código fuente para producción.',
        'COPY . .',
        ''
    );

    fs.writeFileSync(dockerfilePath, lines.join('\n'));
    console.log('[Dockerfile] COPY . . inyectado correctamente.');
}

// ==========================================
// --- LOGS DE DEPLOY EN TIEMPO REAL (SSE) ---
// ==========================================
// Mapa de subdomain → Set<res> (una conexión SSE por pestaña/cliente escuchando)
const deployLogClients = new Map();

function emitDeployLog(subdomain, data) {
    const clients = deployLogClients.get(subdomain);
    if (!clients || clients.size === 0) return;
    const payload = JSON.stringify(data);
    clients.forEach(res => {
        try { res.write(`data: ${payload}\n\n`); } catch (e) {}
    });
}

function deployLog(subdomain, type, message) {
    if (type === 'error') console.error(`[${subdomain}] ${message}`);
    else console.log(`[${subdomain}] ${message}`);
    emitDeployLog(subdomain, { type, message, ts: Date.now() });
}

// ==========================================
// --- RATE LIMITING DE DEPLOYS POR USUARIO ---
// ==========================================
// En memoria (no persiste entre reinicios) — suficiente porque los reinicios
// del servidor son poco frecuentes en este stack.
const deployInProgress = new Map(); // userId → número de deploys activos
const deployHistory    = new Map(); // userId → array de timestamps

const MAX_CONCURRENT_DEPLOYS = 3;   // deploys simultáneos por usuario
const MAX_DEPLOYS_PER_HOUR   = 10;  // deploys por hora por usuario
const ONE_HOUR_MS            = 60 * 60 * 1000;

function canDeploy(userId) {
    const concurrent = deployInProgress.get(userId) || 0;
    if (concurrent >= MAX_CONCURRENT_DEPLOYS) {
        return {
            allowed: false,
            code: 'CONCURRENT_LIMIT',
            reason: `Tienes ${concurrent} deploys en progreso. Espera a que terminen antes de iniciar otro.`,
        };
    }

    const now = Date.now();
    const history = (deployHistory.get(userId) || []).filter(t => now - t < ONE_HOUR_MS);
    deployHistory.set(userId, history);

    if (history.length >= MAX_DEPLOYS_PER_HOUR) {
        const resetIn = Math.ceil((history[0] + ONE_HOUR_MS - now) / 60000);
        return {
            allowed: false,
            code: 'HOURLY_LIMIT',
            reason: `Límite de ${MAX_DEPLOYS_PER_HOUR} deploys por hora alcanzado. Podrás desplegar en ${resetIn} minuto${resetIn > 1 ? 's' : ''}.`,
        };
    }

    return { allowed: true };
}

function startDeployTracking(userId) {
    deployInProgress.set(userId, (deployInProgress.get(userId) || 0) + 1);
    const history = deployHistory.get(userId) || [];
    history.push(Date.now());
    deployHistory.set(userId, history);
}

function endDeployTracking(userId) {
    const current = deployInProgress.get(userId) || 1;
    if (current <= 1) deployInProgress.delete(userId);
    else deployInProgress.set(userId, current - 1);
}

// Sin límite de proyectos activos por usuario: solo quedan los de ritmo de arriba
// (por hora y simultáneos), que protegen al servidor de builds en ráfaga.

const runDockerBuild = (stream, subdomain) => new Promise((resolve, reject) => {
    docker.modem.followProgress(stream, (err, outputRes) => {
        if (err) return reject(err);
        outputRes.forEach(line => {
            if (line.stream) {
                process.stdout.write(line.stream);
                const msg = line.stream.trim();
                if (msg && subdomain) deployLog(subdomain, 'build', msg);
            }
            if (line.error) {
                process.stderr.write(line.error);
                if (subdomain) deployLog(subdomain, 'error', line.error.trim());
            }
        });
        const errorLine = outputRes.find(l => l.error);
        if (errorLine) {
            const e = new Error(`Docker build falló: ${errorLine.error.trim()}`);
            e.buildOutput = outputRes.map(l => l.stream || l.error || '').join('');
            return reject(e);
        }
        resolve(outputRes);
    });
});

// ==========================================
// --- VARIABLES DE ENTORNO POR DEPLOY ---
// ==========================================
// Única fuente de verdad: un archivo cifrado por subdominio. deployApp las lee de aquí, así que
// el formulario, el Redeploy y el webhook nunca tienen que pasarlas. Los valores no se escriben
// en etiquetas de Docker ni en logs (solo los nombres).
const { parseEnv } = require('./envParser');

// Misma expresión que WEBHOOKS_DIR: DEPLOYS_DIR se declara más abajo (TDZ)
const ENV_DIR = path.join(process.env.DEPLOYS_DIR || path.join(__dirname, '..', '..'), 'env');
const ENV_FILE = path.join(ENV_DIR, 'vars.json');
// Derivada del mismo secreto que firma las sesiones. Si solo se usara SESSION_SECRET y en
// producción solo existiera JWT_SECRET, la clave sería 'dev-secret'. Si el secreto cambia,
// las variables guardadas dejan de poder leerse y hay que volver a escribirlas.
const ENV_KEY = crypto.createHash('sha256')
    .update('env-vars:' + (process.env.JWT_SECRET || process.env.SESSION_SECRET || 'dev-secret')).digest();
const ENV_LIMITS = { count: 100, key: 128, value: 32 * 1024, total: 128 * 1024 };
const ENV_BLOCKED = new Set(['PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH']);

function envEncrypt(plain) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', ENV_KEY, iv);
    const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.');
}
function envDecrypt(text) {
    const [iv, tag, enc] = text.split('.').map(x => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', ENV_KEY, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

function readEnvStore() {
    try { return JSON.parse(fs.readFileSync(ENV_FILE, 'utf8')); } catch { return {}; }
}
function writeEnvStore(data) {
    fs.mkdirSync(ENV_DIR, { recursive: true });
    const tmp = `${ENV_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, ENV_FILE);            // escritura atómica
}

// → [{ key, value }]. Si no se puede descifrar, devuelve [] y lo avisa sin mostrar nada
function getDeployEnv(subdomain) {
    const entry = readEnvStore()[subdomain];
    if (!entry) return [];
    try { return JSON.parse(envDecrypt(entry.data)); }
    catch { console.warn(`[Env] ${subdomain}: no se pudieron descifrar las variables (¿cambió JWT_SECRET?)`); return []; }
}
function setDeployEnv(subdomain, userId, vars) {
    const store = readEnvStore();
    const unique = [...new Map(vars.map(v => [v.key, { key: v.key, value: v.value }])).values()];   // la última clave gana
    if (unique.length === 0) delete store[subdomain];
    else store[subdomain] = { userId: String(userId), updatedAt: new Date().toISOString(), data: envEncrypt(JSON.stringify(unique)) };
    writeEnvStore(store);
}
function deleteDeployEnv(subdomain) {
    const store = readEnvStore();
    if (store[subdomain]) { delete store[subdomain]; writeEnvStore(store); }
}

function validateEnv(vars) {
    const problems = [];
    if (vars.length > ENV_LIMITS.count) problems.push(`Máximo ${ENV_LIMITS.count} variables`);
    let total = 0;
    for (const { key, value } of vars) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.length > ENV_LIMITS.key) problems.push(`Nombre inválido: ${String(key).slice(0, 40)}`);
        if (ENV_BLOCKED.has(key)) problems.push(`${key} no se puede redefinir`);
        if (String(value).includes('\0')) problems.push(`${key}: el valor contiene un carácter nulo`);
        if (Buffer.byteLength(String(value)) > ENV_LIMITS.value) problems.push(`${key}: valor demasiado largo`);
        total += key.length + Buffer.byteLength(String(value));
    }
    if (total > ENV_LIMITS.total) problems.push('Las variables ocupan demasiado en total');
    return problems;
}

// [{ key, value }] desde el cuerpo de una petición (se ignoran las filas sin nombre)
function envFromBody(list) {
    return list
        .map(v => ({ key: String(v?.key ?? '').trim(), value: String(v?.value ?? '') }))
        .filter(v => v.key);
}

// Variables de StarDest + las del usuario (las del usuario ganan). Solo se registran nombres, nunca valores.
function mergeEnv(injected, userVars, subdomain) {
    const map = new Map();
    for (const e of injected) { const i = e.indexOf('='); map.set(e.slice(0, i), e.slice(i + 1)); }
    const replaced = [];
    for (const { key, value } of userVars) {
        if (map.has(key) && map.get(key) !== value) replaced.push(key);
        map.set(key, value);
    }
    if (userVars.length) {
        console.log(`[Env] ${subdomain}: ${userVars.length} variables propias (${userVars.map(v => v.key).join(', ')})`);
        deployLog(subdomain, 'info', `Variables de entorno: ${userVars.map(v => v.key).join(', ')}`);
        if (replaced.length) {
            console.log(`[Env] ${subdomain}: reemplazan valores de StarDest: ${replaced.join(', ')}`);
            deployLog(subdomain, 'info', `Tus variables reemplazan las de StarDest: ${replaced.join(', ')}`);
        }
    }
    return [...map].map(([k, v]) => `${k}=${v}`);
}

// ── Variables en el build ──
// Las de prefijo público acaban dentro del JavaScript compilado: no son secretas.
const PUBLIC_ENV_PREFIXES = ['VITE_', 'NEXT_PUBLIC_', 'REACT_APP_', 'NUXT_PUBLIC_', 'EXPO_PUBLIC_', 'GATSBY_', 'PUBLIC_'];
const isPublicVar = (key) => PUBLIC_ENV_PREFIXES.some(p => key.startsWith(p));

// Líneas para los Dockerfiles QUE GENERA StarDest, antes del `RUN npm run build`.
// Solo llevan el nombre: el valor viaja por buildargs y nunca se escribe en el Dockerfile.
function buildEnvLines(userVars) {
    return userVars.filter(v => isPublicVar(v.key)).map(v => `ARG ${v.key}\nENV ${v.key}=$${v.key}`).join('\n');
}

// generateFrontendDockerfile corre antes de conocer las variables (la detección del monorepo
// es síncrona): deja esta marca y applyBuildEnvMarker la reemplaza justo antes de construir.
// Un Dockerfile del repo nunca la tiene, así que no se toca.
const BUILD_ENV_MARKER = '# @stardest-build-env';
function applyBuildEnvMarker(dockerfilePath, userVars) {
    let text;
    try { text = fs.readFileSync(dockerfilePath, 'utf8'); } catch { return; }
    if (!text.includes(BUILD_ENV_MARKER)) return;
    fs.writeFileSync(dockerfilePath, text.split(BUILD_ENV_MARKER).join(buildEnvLines(userVars)));
}

// Build args para un Dockerfile ya escrito (generado o del repo): solo las variables que declara con ARG
function buildArgsFor(dockerfilePath, userVars) {
    let text = '';
    try { text = fs.readFileSync(dockerfilePath, 'utf8'); } catch { return {}; }
    const declared = new Set([...text.matchAll(/^\s*ARG\s+([A-Za-z_][A-Za-z0-9_]*)/gim)].map(m => m[1]));
    const args = {};
    for (const { key, value } of userVars) if (declared.has(key)) args[key] = value;
    return args;
}

// Copia una sola vez las variables que vivían en la etiqueta deploy.userEnv (formato "CLAVE=valor")
// Se marca como hecha: si alguien vacía sus variables antes de redesplegar, la etiqueta vieja
// sigue en el contenedor y no debe restaurarlas en el siguiente arranque.
async function migrateEnvLabels() {
    const done = path.join(ENV_DIR, '.migrated-from-labels');
    if (fs.existsSync(done)) return;
    const store = readEnvStore();
    const containers = await docker.listContainers({ all: true });
    let migrated = 0;
    for (const c of containers) {
        const raw = c.Labels['deploy.userEnv'];
        if (!raw || !(c.Names[0] || '').startsWith('/container-')) continue;
        const sub = c.Labels['deploy.subdomain'] || c.Names[0].replace(/^\/container-/, '').replace(/-(backend|frontend)$/, '');
        if (store[sub]) continue;
        try {
            const vars = JSON.parse(raw).map(v => typeof v === 'string'
                ? { key: v.slice(0, v.indexOf('=')), value: v.slice(v.indexOf('=') + 1) }
                : { key: v.key, value: v.value }).filter(v => v.key);
            if (vars.length && !validateEnv(vars).length) {
                setDeployEnv(sub, c.Labels['deploy.userId'] || 'unknown', vars);
                store[sub] = true;   // el backend y el frontend de un deploy dual no se migran dos veces
                migrated++;
            }
        } catch { /* etiqueta con otro formato: se ignora */ }
    }
    if (migrated) console.log(`[Env] Migradas las variables de ${migrated} deploys desde etiquetas`);
    fs.mkdirSync(ENV_DIR, { recursive: true });
    fs.writeFileSync(done, new Date().toISOString());
}

async function deployDualService(deployPlan, subdomain, branch, repoUrl, userId, userEmail, dbType, repoPath, rootDir = null, spacePlan = null) {
    // Etiqueta solo si el usuario eligió carpeta (ver deployApp)
    const rootLabel = rootDir ? { "deploy.rootDir": rootDir } : {};
    // Espacio: la memoria del deploy se reparte; el frontend (nginx con estáticos) necesita poco
    const frontendMb = spacePlan ? Math.min(64, Math.floor(spacePlan.memoryMb / 2)) : 0;
    const backendLimits = spacePlan ? spaceContainerLimits(spacePlan.memoryMb - frontendMb) : { host: {}, labels: {} };
    const frontendLimits = spacePlan ? spaceContainerLimits(frontendMb) : { host: {}, labels: {} };
    const { backend, frontend } = deployPlan;
    const userEnv = getDeployEnv(subdomain);
    const backendImageName = `user-app-${subdomain.toLowerCase()}-backend`;
    const frontendImageName = `user-app-${subdomain.toLowerCase()}-frontend`;

    console.log(`[Dual] Iniciando deploy dual para ${subdomain}`);

    // 1. Provisionar DB si aplica (solo se conecta al backend)
    let dbCredentials = null;
    if (dbType) {
        dbCredentials = await provisionDatabase(subdomain, dbType, backend.buildContext, userId);
    }

    // 2. Parchar y construir imagen del BACKEND
    ensureDockerfileCopiesSource(backend.dockerfilePath);
    applyBuildEnvMarker(backend.dockerfilePath, userEnv);
    console.log(`[Dual] Construyendo backend desde ${backend.buildContext}...`);
    let stream = await docker.buildImage(
        { context: backend.buildContext, src: ['.'] },
        { t: backendImageName, dockerfile: path.basename(backend.dockerfilePath), buildargs: buildArgsFor(backend.dockerfilePath, userEnv) }
    );
    await runDockerBuild(stream, subdomain);

    // 3. Parchar y construir imagen del FRONTEND
    ensureDockerfileCopiesSource(frontend.dockerfilePath);
    applyBuildEnvMarker(frontend.dockerfilePath, userEnv);
    console.log(`[Dual] Construyendo frontend desde ${frontend.buildContext}...`);
    const buildFrontend = async () => {
        const fstream = await docker.buildImage(
            { context: frontend.buildContext, src: ['.'] },
            { t: frontendImageName, dockerfile: path.basename(frontend.dockerfilePath), buildargs: buildArgsFor(frontend.dockerfilePath, userEnv) }
        );
        await runDockerBuild(fstream, subdomain);
    };
    // Un frontend Flutter entra en la cola de builds de Flutter (uno a la vez por la RAM)
    const isFlutterFrontend = /flutter build web/.test(fs.readFileSync(frontend.dockerfilePath, 'utf8'));
    // (findOrphanServiceDirs es síncrono y no puede consultar la última estable: acá se
    // resuelve la versión y se regenera el Dockerfile antes de construir)
    if (isFlutterFrontend) await buildFlutterWithRetry(frontend.buildContext, subdomain, buildFrontend);
    else await buildFrontend();

    // Almacenamiento persistente: en el backend (el frontend es nginx con estáticos)
    recordSuggestions(subdomain, userId, suggestMountPaths({ dockerfilePath: backend.dockerfilePath, serviceConfig: backend.config }));
    const storage = await deployMounts(subdomain, userId);

    // 4. Limpiar contenedores anteriores (backend, frontend, y el legacy single si existía)
    const containers = await docker.listContainers({ all: true });
    for (const suffix of ['-backend', '-frontend', '']) {
        const existing = containers.find(c => c.Names.includes(`/container-${subdomain}${suffix}`));
        if (existing) {
            await docker.getContainer(existing.Id).remove({ force: true });
        }
    }

    // 5. Variables de entorno del backend (incluye mapeo de DB si aplica)
    let backendEnv = [];
    if (dbCredentials) {
        backendEnv = dbCredentials.dbType === 'mysql' ? [
            `MYSQLHOST=${dbCredentials.dbHost}`,
            `MYSQLPORT=${dbCredentials.dbPort}`,
            `MYSQLDATABASE=${dbCredentials.dbName}`,
            `MYSQLUSER=${dbCredentials.dbUser}`,
            `MYSQLPASSWORD=${dbCredentials.dbPassword}`,
            `DATABASE_URL=mysql://${dbCredentials.dbUser}:${dbCredentials.dbPassword}@${dbCredentials.dbHost}:${dbCredentials.dbPort}/${dbCredentials.dbName}`,
        ] : [
            `PGHOST=${dbCredentials.dbHost}`,
            `PGPORT=${dbCredentials.dbPort}`,
            `PGDATABASE=${dbCredentials.dbName}`,
            `PGUSER=${dbCredentials.dbUser}`,
            `PGPASSWORD=${dbCredentials.dbPassword}`,
            `DATABASE_URL=postgresql://${dbCredentials.dbUser}:${dbCredentials.dbPassword}@${dbCredentials.dbHost}:${dbCredentials.dbPort}/${dbCredentials.dbName}?sslmode=disable`,
            `PGSSLMODE=disable`,
        ];

        // Backend huérfano (sin compose usable): no hay servicio de BD que mapear
        const composeServices = deployPlan.composeServices || {};
        const dbServiceName = Object.keys(composeServices).find(name => isInfraService(name, composeServices[name])) || null;
        const mappedEnv = mapAppEnvToDbCredentials(backend.config, dbServiceName, dbCredentials);
        backendEnv = [...backendEnv, ...mappedEnv];
    }

    // Dominios propios verificados: mismas reglas que en modo simple (websecure + Let's Encrypt).
    // El frontend recibe el dominio y el backend su /api, igual que en {subdomain}.stardest.com.
    const dualDomains = Object.entries(readCustomDomains())
        .filter(([, v]) => v.subdomain === subdomain && v.verified !== false).map(([d]) => d);
    const domainRouter = (router, rule, service, priority) => ({
        [`traefik.http.routers.${router}.rule`]: rule,
        [`traefik.http.routers.${router}.entrypoints`]: 'websecure',
        [`traefik.http.routers.${router}.tls`]: 'true',
        [`traefik.http.routers.${router}.tls.certresolver`]: 'letsencrypt',
        [`traefik.http.routers.${router}.service`]: service,
        [`traefik.http.routers.${router}.priority`]: priority,
    });
    const backendDomainLabels = Object.assign({}, ...dualDomains.map((d, i) =>
        domainRouter(`${subdomain}-custom-api-${i}`, `Host(\`${d}\`) && PathPrefix(\`/api\`)`, `${subdomain}-backend`, '30')));
    const frontendDomainLabels = Object.assign({}, ...dualDomains.map((d, i) =>
        domainRouter(`${subdomain}-custom-${i}`, `Host(\`${d}\`)`, `${subdomain}-frontend`, '20')));

    // 6. Lanzar contenedor BACKEND con PathPrefix /api
    let backendPort = backend.port || '80';
    // PORT del usuario: Traefik apunta a ese puerto (si no, el backend escucharía en otro y daría 502)
    const userPort = userEnv.find(v => v.key === 'PORT');
    if (userPort && /^\d{2,5}$/.test(userPort.value)) backendPort = String(userPort.value);
    const backendContainer = await docker.createContainer({
        Image: backendImageName,
        name: `container-${subdomain}-backend`,
        Env: mergeEnv(backendEnv, userEnv, subdomain),
        Labels: {
            "traefik.enable": "true",
            [`traefik.http.routers.${subdomain}-backend.rule`]: `Host(\`${subdomain}.stardest.com\`) && PathPrefix(\`/api\`)`,
            [`traefik.http.routers.${subdomain}-backend.entrypoints`]: "web",
            [`traefik.http.routers.${subdomain}-backend.priority`]: "10",
            [`traefik.http.services.${subdomain}-backend.loadbalancer.server.port`]: backendPort,
            "deploy.subdomain": subdomain,
            "deploy.role": "backend",
            "deploy.branch": branch || "main",
            "deploy.repo": repoUrl,
            ...rootLabel,
            "deploy.timestamp": new Date().toISOString(),
            "deploy.userId": userId || 'anonymous',
            "deploy.userEmail": userEmail || 'anonymous',
            ...(dbCredentials ? {
                "deploy.db.type":       dbCredentials.dbType,
                "deploy.db.host":       dbCredentials.dbHost,
                "deploy.db.port":       dbCredentials.dbPort,
                "deploy.db.name":       dbCredentials.dbName,
                "deploy.db.user":       dbCredentials.dbUser,
                "deploy.db.password":   dbCredentials.dbPassword,
                "deploy.db.adminerUrl": dbCredentials.adminerUrl || '',
            } : {}),
            ...backendLimits.labels,
            ...backendDomainLabels,
            ...storage.labels,
        },
        HostConfig: {
            NetworkMode: "deploys_internal_network",
            RestartPolicy: { Name: "always" },
            Privileged: true,
            ...backendLimits.host,
            ...(storage.Mounts.length ? { Mounts: storage.Mounts } : {}),
        }
    });
    if (spacePlan) await attachToSpaceNetwork(userId, backendContainer.id).catch(e => console.warn(`[Spaces] red privada: ${e.message}`));
    await backendContainer.start();
    console.log(`[Dual] ✓ Backend desplegado en ${subdomain}.stardest.com/api`);

    // Correr migraciones en el backend si aplica
    const migrationCmd = detectMigrationCommand(repoPath, backend.buildContext);
    if (migrationCmd && dbCredentials) {
        await runMigrations(`container-${subdomain}-backend`, migrationCmd.cmd);
    }

    // 7. Lanzar contenedor FRONTEND como catch-all
    const frontendPort = frontend.port || '80';
    const frontendContainer = await docker.createContainer({
        Image: frontendImageName,
        name: `container-${subdomain}-frontend`,
        Env: [],   // nginx estático: las variables públicas ya van dentro del build
        Labels: {
            "traefik.enable": "true",
            [`traefik.http.routers.${subdomain}-frontend.rule`]: `Host(\`${subdomain}.stardest.com\`)`,
            [`traefik.http.routers.${subdomain}-frontend.entrypoints`]: "web",
            [`traefik.http.routers.${subdomain}-frontend.priority`]: "5",
            [`traefik.http.services.${subdomain}-frontend.loadbalancer.server.port`]: frontendPort,
            "deploy.subdomain": subdomain,
            "deploy.role": "frontend",
            "deploy.branch": branch || "main",
            "deploy.repo": repoUrl,
            ...rootLabel,
            "deploy.timestamp": new Date().toISOString(),
            "deploy.userId": userId || 'anonymous',
            "deploy.userEmail": userEmail || 'anonymous',
            ...frontendLimits.labels,
            ...frontendDomainLabels,
        },
        HostConfig: {
            NetworkMode: "deploys_internal_network",
            RestartPolicy: { Name: "always" },
            ...frontendLimits.host,
        }
    });
    await frontendContainer.start();
    console.log(`[Dual] ✓ Frontend desplegado en ${subdomain}.stardest.com`);

    return `https://${subdomain}.stardest.com`;
}

// ==========================================
// --- DETECCIÓN Y EJECUCIÓN DE MIGRACIONES ---
// ==========================================

function detectMigrationCommand(repoPath, appDirPath) {
    const searchPath = appDirPath || repoPath;

    const pkgPath = path.join(searchPath, 'package.json');
    if (fs.existsSync(pkgPath)) {
        try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            const scripts = pkg.scripts || {};
            const deps = { ...pkg.dependencies, ...pkg.devDependencies };

            const migrationScriptKeys = [
                'migration:run', 'migrate', 'db:migrate', 'migration:run:prod',
                'typeorm:migrate', 'prisma:migrate', 'migrate:deploy',
                'db:migrate:deploy', 'migration', 'migrations:run',
            ];
            for (const key of migrationScriptKeys) {
                if (scripts[key]) {
                    console.log(`[Migration] Script encontrado en package.json: npm run ${key}`);
                    return { cmd: `npm run ${key}`, type: 'npm' };
                }
            }

            if (deps.prisma || deps['@prisma/client']) {
                console.log('[Migration] Prisma detectado');
                return { cmd: 'npx prisma migrate deploy', type: 'prisma' };
            }
            if (deps.typeorm || deps['@nestjs/typeorm']) {
                const dataSources = [
                    'src/data-source.ts', 'src/database/data-source.ts',
                    'src/config/data-source.ts', 'src/typeorm.config.ts',
                    'dist/data-source.js', 'data-source.ts',
                ];
                const found = dataSources.find(ds => fs.existsSync(path.join(searchPath, ds)));
                if (found) {
                    const isDist = found.startsWith('dist/');
                    const dsPath = isDist ? found : `dist/${found.replace('.ts', '.js')}`;
                    console.log(`[Migration] TypeORM detectado con data-source: ${found}`);
                    return {
                        cmd: `npm run build 2>/dev/null; npx typeorm migration:run -d ${dsPath}`,
                        type: 'typeorm'
                    };
                }
                console.log('[Migration] TypeORM detectado sin data-source explícito, intentando npm run migration:run');
                return { cmd: 'npm run build 2>/dev/null; npx typeorm migration:run', type: 'typeorm' };
            }
            if (deps['sequelize-cli'] || deps.sequelize) {
                console.log('[Migration] Sequelize detectado');
                return { cmd: 'npx sequelize-cli db:migrate', type: 'sequelize' };
            }
            if (deps.knex) {
                console.log('[Migration] Knex detectado');
                return { cmd: 'npx knex migrate:latest', type: 'knex' };
            }
        } catch (e) {
            console.warn('[Migration] Error leyendo package.json:', e.message);
        }
    }

    const reqPath = path.join(searchPath, 'requirements.txt');
    if (fs.existsSync(reqPath)) {
        const req = fs.readFileSync(reqPath, 'utf8').toLowerCase();
        if (req.includes('alembic')) {
            console.log('[Migration] Alembic detectado');
            return { cmd: 'alembic upgrade head', type: 'alembic' };
        }
        if (req.includes('flask-migrate') || req.includes('flask_migrate')) {
            console.log('[Migration] Flask-Migrate detectado');
            return { cmd: 'flask db upgrade', type: 'flask-migrate' };
        }
    }

    const composerPath = path.join(searchPath, 'composer.json');
    if (fs.existsSync(composerPath)) {
        try {
            const composer = JSON.parse(fs.readFileSync(composerPath, 'utf8'));
            const require = { ...composer.require, ...composer['require-dev'] };
            if (require['laravel/framework'] || require['laravel/laravel']) {
                console.log('[Migration] Laravel detectado');
                return { cmd: 'php artisan migrate --force', type: 'laravel' };
            }
            if (require['doctrine/migrations']) {
                console.log('[Migration] Doctrine detectado');
                return { cmd: 'php bin/console doctrine:migrations:migrate --no-interaction', type: 'doctrine' };
            }
        } catch (e) {}
    }

    if (fs.existsSync(path.join(searchPath, 'flyway.conf')) || fs.existsSync(path.join(searchPath, 'flyway.toml'))) {
        console.log('[Migration] Flyway detectado');
        return { cmd: 'flyway migrate', type: 'flyway' };
    }

    if (fs.existsSync(path.join(searchPath, 'liquibase.properties'))) {
        console.log('[Migration] Liquibase detectado');
        return { cmd: 'liquibase update', type: 'liquibase' };
    }

    console.log('[Migration] No se detectó ningún ORM con migraciones.');
    return null;
}

// Detecta la versión de Node requerida desde "engines.node" en package.json,
// limitada a las LTS con imagen oficial en Docker Hub (18/20/22). Si no hay
// package.json, no hay campo "engines.node", o no se puede parsear, cae a 20
// (la versión que ya se usaba hardcodeada antes de esta función).
function detectNodeVersion(repoPath) {
    const pkgPath = path.join(repoPath, 'package.json');
    if (!fs.existsSync(pkgPath)) return '20';
    try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const engines = pkg.engines?.node;
        if (!engines) return '20';
        const match = engines.match(/(\d+)/);
        if (!match) return '20';
        const major = parseInt(match[1]);
        if (major >= 22) return '22';
        if (major >= 20) return '20';
        if (major >= 18) return '18';
        return '20';
    } catch (e) {
        console.warn('[Node] Error leyendo engines.node de package.json:', e.message);
        return '20';
    }
}

// ── Detección de framework Python ──────────────────────────────

const PY_IGNORED_DIRS = new Set([
    'node_modules', '.git', 'venv', '.venv', 'env', '__pycache__',
    'site-packages', 'dist', 'build', 'tests', 'test',
]);
const PY_NAME_PRIORITY = ['app.py', 'main.py', 'server.py', 'run.py', 'wsgi.py', 'asgi.py', 'application.py'];

// Lee texto quitando BOM (UTF-8) y soportando UTF-16 (requirements generados en PowerShell)
function readTextFileSafe(filePath) {
    const buf = fs.readFileSync(filePath);
    if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
        return buf.subarray(2).toString('utf16le');
    }
    if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
        const body = Buffer.from(buf.subarray(2, buf.length - ((buf.length - 2) % 2)));
        return body.swap16().toString('utf16le');
    }
    let text = buf.toString('utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return text;
}

// Lista los .py del repo (hasta 4 niveles), ordenados por profundidad y nombre preferido
function listPythonFiles(root) {
    const out = [];
    const walk = (dir, depth) => {
        if (depth > 4) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            const abs = path.join(dir, e.name);
            if (e.isDirectory()) {
                if (!PY_IGNORED_DIRS.has(e.name) && !e.name.startsWith('.')) walk(abs, depth + 1);
            } else if (e.name.endsWith('.py')) {
                out.push({ abs, rel: path.relative(root, abs).replace(/\\/g, '/'), depth, name: e.name });
            }
        }
    };
    walk(root, 0);
    out.sort((a, b) => {
        if (a.depth !== b.depth) return a.depth - b.depth;
        const pa = PY_NAME_PRIORITY.indexOf(a.name);
        const pb = PY_NAME_PRIORITY.indexOf(b.name);
        return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb);
    });
    return out;
}

// "src/api/app.py" → "src.api.app" · "app/__init__.py" → "app"
function toPyModule(rel) {
    return rel.replace(/\.py$/, '').replace(/\//g, '.').replace(/\.__init__$/, '');
}

// Determina el puerto real a partir de una expresión de puerto en el código.
// Si la app lee PORT del entorno, se usa currentPort (el Dockerfile define ENV PORT).
function resolvePyPort(expr, currentPort) {
    if (!expr) return currentPort;
    if (/environ\[\s*['"]PORT['"]\s*\]/.test(expr)) return currentPort;
    const env = expr.match(/(?:environ\.get|getenv)\(\s*['"](\w+)['"]\s*(?:,\s*['"]?(\d+)['"]?)?/);
    if (env && env[1] === 'PORT') return currentPort;
    if (env && env[2]) return env[2];          // otra variable de entorno → se usa su default
    const literal = expr.match(/\b(\d{2,5})\b/);
    if (literal) return literal[1];
    return currentPort;
}

// Encuentra el puerto de una llamada .run(...)
// Soporta: port=5000 | port=port (variable definida en el archivo) | port=int(os.environ.get(...))
// Se toma el resto de la línea (no hasta la primera coma) para no cortar
// expresiones como int(os.environ.get('APP_PORT', 8080)).
function findRunPort(runLine, src, currentPort, frameworkDefault) {
    const portArg = runLine.match(/\bport\s*=\s*(.+)$/);
    if (!portArg) return frameworkDefault;     // .run() sin port → default del framework
    const value = portArg[1].trim();
    const ident = value.match(/^([A-Za-z_]\w*)\s*(?:,|\))/);
    if (ident) {
        const assign = src.match(new RegExp(`^\\s*${ident[1]}\\s*=\\s*(.+)$`, 'm'));
        return resolvePyPort(assign ? assign[1] : null, currentPort);
    }
    return resolvePyPort(value, currentPort);
}

// Devuelve { framework, cmd, port, extraPip } para el Dockerfile de un repo Python.
function detectPythonEntrypoint(repoPath, reqText, currentPort) {
    const req = reqText.toLowerCase();
    const has = (pkg) => new RegExp(`^\\s*${pkg.replace(/[-_]/g, '[-_]')}\\b`, 'm').test(req);
    const extraPip = [];
    const sources = listPythonFiles(repoPath).map(f => {
        let src = '';
        try { src = readTextFileSafe(f.abs); } catch { /* symlink roto / sin permisos: se ignora */ }
        return { ...f, src };
    });

    // 1. Django
    if (fs.existsSync(path.join(repoPath, 'manage.py'))) {
        const wsgi = sources.find(f => f.name === 'wsgi.py' && /get_wsgi_application/.test(f.src));
        if (wsgi) {
            if (!has('gunicorn')) extraPip.push('gunicorn');
            return {
                framework: 'django', port: currentPort, extraPip,
                cmd: ['gunicorn', `${toPyModule(wsgi.rel)}:application`, '--bind', `0.0.0.0:${currentPort}`],
            };
        }
    }

    // 2. FastAPI (admite anotación de tipo: `app: FastAPI = FastAPI(`)
    for (const f of sources) {
        const m = f.src.match(/^\s*([A-Za-z_]\w*)\s*(?::\s*[\w.]+\s*)?=\s*FastAPI\s*\(/m);
        if (m) {
            if (!has('uvicorn')) extraPip.push('uvicorn[standard]');
            return {
                framework: 'fastapi', port: currentPort, extraPip,
                cmd: ['uvicorn', `${toPyModule(f.rel)}:${m[1]}`, '--host', '0.0.0.0', '--port', String(currentPort)],
            };
        }
    }

    // 3. Flask (con o sin Socket.IO)
    for (const f of sources) {
        const m = f.src.match(/^([ \t]*)([A-Za-z_]\w*)\s*(?::\s*[\w.]+\s*)?=\s*Flask\s*\(/m);
        if (!m) continue;

        let target = `${toPyModule(f.rel)}:${m[2]}`;

        // Flask creado dentro de una factory (línea indentada) → module:create_app()
        if (m[1] !== '') {
            const factoryFile = sources.find(s => /^def\s+create_app\s*\(/m.test(s.src));
            if (factoryFile) target = `${toPyModule(factoryFile.rel)}:create_app()`;
        }

        const sio = f.src.match(/^\s*([A-Za-z_]\w*)\s*=\s*SocketIO\s*\(/m);

        if (sio) {
            const runLine = f.src.split('\n').find(l => l.includes(`${sio[1]}.run(`)) || '';
            const bindsAll = /host\s*=\s*['"]0\.0\.0\.0['"]/.test(runLine) || /host\s*=\s*os\.(environ|getenv)/.test(runLine);

            // 3a. El autor ya arranca con socketio.run en 0.0.0.0 → respetarlo
            if (runLine && bindsAll) {
                return {
                    framework: 'flask-socketio', extraPip,
                    port: findRunPort(runLine, f.src, currentPort, '5000'),
                    cmd: ['python', f.rel],
                };
            }

            // 3b. socketio.run escucha en localhost o no existe → gunicorn con worker async
            if (!has('gunicorn')) extraPip.push('gunicorn');
            const worker = has('eventlet') ? ['--worker-class', 'eventlet'] : ['--threads', '100'];
            return {
                framework: 'flask-socketio', port: currentPort, extraPip,
                cmd: ['gunicorn', ...worker, '-w', '1', '--bind', `0.0.0.0:${currentPort}`, target],
            };
        }

        // 3c. Flask sin Socket.IO → gunicorn (nunca el servidor de desarrollo)
        if (!has('gunicorn')) extraPip.push('gunicorn');
        return {
            framework: 'flask', port: currentPort, extraPip,
            cmd: ['gunicorn', '-w', '2', '--bind', `0.0.0.0:${currentPort}`, target],
        };
    }

    // 4. Script con __main__ en la raíz (app.py, main.py, server.py, run.py...)
    const script = sources.find(f =>
        f.depth === 0 &&
        PY_NAME_PRIORITY.includes(f.name) &&
        /if\s+__name__\s*==\s*['"]__main__['"]/.test(f.src)
    );
    if (script) {
        console.warn(`[Python] Framework no reconocido. Arrancando ${script.rel} directamente.`);
        return { framework: 'script', port: currentPort, extraPip, cmd: ['python', script.rel] };
    }

    // 5. Último recurso: comportamiento anterior, con uvicorn garantizado
    console.warn('[Python] No se detectó punto de entrada. Usando uvicorn main:app como último recurso.');
    if (!has('uvicorn')) extraPip.push('uvicorn[standard]');
    return {
        framework: 'unknown', port: currentPort, extraPip,
        cmd: ['uvicorn', 'main:app', '--host', '0.0.0.0', '--port', String(currentPort)],
    };
}

async function runMigrations(containerName, migrationCmd, maxWait = 30000) {
    console.log(`[Migration] Esperando que la app esté lista antes de migrar...`);

    const start = Date.now();
    while (Date.now() - start < maxWait) {
        try {
            const info = await docker.getContainer(containerName).inspect();
            if (info.State.Running) break;
        } catch (e) {}
        await new Promise(resolve => setTimeout(resolve, 2000));
    }

    console.log(`[Migration] Corriendo: ${migrationCmd}`);

    try {
        const execInstance = await docker.getContainer(containerName).exec({
            Cmd: ['sh', '-c', migrationCmd],
            AttachStdout: true,
            AttachStderr: true,
            WorkingDir: '/app',
        });

        const output = await new Promise((resolve, reject) => {
            execInstance.start({ hijack: true }, (err, stream) => {
                if (err) return reject(err);
                let stdout = '';
                let stderr = '';
                stream.on('data', chunk => {
                    const str = chunk.toString();
                    stdout += str;
                    process.stdout.write(`[Migration] ${str}`);
                });
                stream.on('error', chunk => {
                    stderr += chunk.toString();
                });
                stream.on('end', () => resolve({ stdout, stderr }));
                setTimeout(() => resolve({ stdout, stderr: 'timeout' }), 60000);
            });
        });

        if (output.stderr && output.stderr !== 'timeout' && output.stderr.includes('error')) {
            console.warn(`[Migration] Advertencia en migración: ${output.stderr}`);
        } else {
            console.log(`[Migration] ✓ Migraciones completadas`);
        }
    } catch (err) {
        console.warn(`[Migration] Error al correr migraciones (el deploy sigue): ${err.message}`);
    }
}

// ==========================================
// --- FUNCIÓN MAESTRA DE DESPLIEGUE ---
// ==========================================
// ── Flutter / Dart ─────────────────────────────────────────────
// (usa `yaml` = js-yaml, importado en la sección de monorepos)

function readPubspec(dir) {
    const file = path.join(dir, 'pubspec.yaml');
    if (!fs.existsSync(file)) return null;
    try {
        const doc = yaml.load(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
        return doc && typeof doc === 'object' ? doc : null;
    } catch {
        return null;
    }
}

// Archivo de arranque de un servidor Dart: pubspec.executables → server.dart → main.dart → <nombre>.dart → único archivo
function detectDartEntrypoint(dir, pub) {
    const binDir = path.join(dir, 'bin');
    if (!fs.existsSync(binDir)) return null;
    const files = fs.readdirSync(binDir).filter(f => f.endsWith('.dart'));
    if (files.length === 0) return null;

    for (const [name, script] of Object.entries(pub.executables || {})) {
        const file = `${script || name}.dart`;
        if (files.includes(file)) return `bin/${file}`;
    }
    const preferred = ['server.dart', 'main.dart', `${pub.name}.dart`].find(f => files.includes(f));
    if (preferred) return `bin/${preferred}`;
    return files.length === 1 ? `bin/${files[0]}` : null;
}

// → { kind: 'flutter' | 'dart' | 'unsupported', ... } o null si no es un proyecto Dart
function detectDartProject(dir) {
    const pub = readPubspec(dir);
    if (!pub) return null;
    const deps = pub.dependencies || {};

    if (deps.flutter || pub.flutter) return { kind: 'flutter', name: pub.name };

    if (deps.dart_frog || deps.serverpod) {
        return {
            kind: 'unsupported',
            reason: 'dart_frog y Serverpod todavía no están soportados: necesitan un paso de generación de código antes de compilar.',
        };
    }

    const entry = detectDartEntrypoint(dir, pub);
    return entry ? { kind: 'dart', name: pub.name, entry } : null;
}

// Versión de Flutter fijada con FVM (.fvmrc o el formato anterior). Si no hay, usa 'stable'.
function detectFlutterVersion(dir) {
    const sources = [
        [path.join(dir, '.fvmrc'), j => j.flutter],
        [path.join(dir, '.fvm', 'fvm_config.json'), j => j.flutterSdkVersion],
    ];
    for (const [file, pick] of sources) {
        try {
            const v = String(pick(JSON.parse(fs.readFileSync(file, 'utf8'))) || '');
            if (/^\d+\.\d+\.\d+$/.test(v)) return v;
        } catch { /* sin archivo o JSON inválido */ }
    }
    return 'stable';
}

// Última versión estable de Flutter según el listado oficial de releases
async function resolveLatestStableFlutter() {
    try {
        const res = await fetch('https://storage.googleapis.com/flutter_infra_release/releases/releases_linux.json', {
            signal: AbortSignal.timeout(8000),
        });
        const data = await res.json();
        const hash = data.current_release?.stable;
        const release = data.releases.find(r => r.hash === hash && r.channel === 'stable');
        return /^\d+\.\d+\.\d+$/.test(release?.version || '') ? release.version : null;
    } catch {
        return null;
    }
}

// → { version, source }: 'pinned' (.fvmrc), 'latest' (listado oficial) o 'fallback' (imagen de Cirrus Labs)
async function resolveFlutterVersion(dir) {
    const pinned = detectFlutterVersion(dir);
    if (pinned !== 'stable') return { version: pinned, source: 'pinned' };
    const latest = await resolveLatestStableFlutter();
    return latest ? { version: latest, source: 'latest' } : { version: 'stable', source: 'fallback' };
}

// Genera el Dockerfile de Flutter en `dir` y ejecuta `build()` dentro de la cola de Flutter.
// Si `pub get` falla porque el proyecto necesita otro Dart, reintenta una vez con la
// versión de Flutter que sugiere pub. La usan la app Flutter sola y el frontend de un monorepo.
async function buildFlutterWithRetry(dir, subdomain, build) {
    const resolved = await resolveFlutterVersion(dir);
    console.log(`[Flutter] Versión: ${resolved.version} (${resolved.source})`);
    deployLog(subdomain, 'info', `Flutter ${resolved.version} (${resolved.source === 'pinned' ? 'fijada en .fvmrc' : resolved.source === 'latest' ? 'última estable' : 'imagen de respaldo'})`);

    const attempt = async (version) => {
        writeFlutterWebDockerfile(dir, version);
        await build();
    };

    await runExclusiveFlutterBuild(subdomain, async () => {
        try {
            await attempt(resolved.version);
        } catch (e) {
            // pub get dice qué versión de Flutter incluye el Dart que el proyecto necesita
            const m = (e.buildOutput || '').match(/Try using the Flutter SDK version:\s*(\d+\.\d+\.\d+)\b/);
            if (!m || m[1] === resolved.version) throw e;
            console.log(`[Flutter] El proyecto necesita Flutter ${m[1]}; reintentando (usaba ${resolved.version})`);
            deployLog(subdomain, 'info', `El proyecto necesita Flutter ${m[1]}; reintentando...`);
            await attempt(m[1]);
        }
    });
}

// nginx de Flutter en un archivo aparte (no con echo/printf en el Dockerfile: evita problemas de escape)
const FLUTTER_NGINX_CONF = `server {
    listen 3000;
    root /usr/share/nginx/html;
    index index.html;

    # Estos archivos deciden qué versión de la app carga el navegador.
    # Si se cachean, los usuarios siguen viendo la versión anterior tras un redeploy.
    location = /index.html                { add_header Cache-Control "no-cache"; }
    location = /flutter_service_worker.js { add_header Cache-Control "no-cache"; }
    location = /flutter_bootstrap.js      { add_header Cache-Control "no-cache"; }
    location = /version.json              { add_header Cache-Control "no-cache"; }
    location = /main.dart.js              { add_header Cache-Control "no-cache"; }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
`;

// Escribe el Dockerfile de Flutter Web y devuelve su ruta
function writeFlutterWebDockerfile(dir, flutterVersion) {
    const hasWeb = fs.existsSync(path.join(dir, 'web', 'index.html'));
    if (!hasWeb) console.log('[Flutter] El proyecto no tiene web/: se agregará con "flutter create . --platforms web"');

    fs.writeFileSync(path.join(dir, 'stardest-nginx.conf'), FLUTTER_NGINX_CONF);
    if (!fs.existsSync(path.join(dir, '.dockerignore'))) {
        fs.writeFileSync(path.join(dir, '.dockerignore'), '.git\n.dart_tool\nbuild\nandroid\nios\nmacos\nlinux\nwindows\n');
    }

    // SDK desde el repositorio oficial (cualquier versión publicada). Siempre un tag concreto:
    // un clon superficial de la rama "stable" no trae tags y el SDK reportaría una versión
    // desconocida. La imagen de Cirrus Labs queda solo de respaldo (va atrasada).
    // flutterVersion siempre es "stable" o X.Y.Z validado por regex: nunca texto arbitrario del repo.
    const sdkStage = flutterVersion === 'stable'
        ? `FROM ghcr.io/cirruslabs/flutter:stable AS builder
ENV CI=true`
        : `FROM debian:bookworm-slim AS builder
RUN apt-get update && apt-get install -y --no-install-recommends git curl unzip xz-utils zip file ca-certificates && rm -rf /var/lib/apt/lists/*
ENV PATH=/opt/flutter/bin:$PATH CI=true
RUN git config --global --add safe.directory /opt/flutter \\
 && git clone --depth 1 --branch ${flutterVersion} https://github.com/flutter/flutter.git /opt/flutter \\
 && flutter precache --web \\
 && flutter --version`;

    const dockerfile = `${sdkStage}
WORKDIR /app
RUN flutter config --no-analytics --no-cli-animations
COPY pubspec.* ./
RUN flutter pub get || true
COPY . .
${hasWeb ? '' : 'RUN flutter create . --platforms web\n'}RUN flutter pub get
RUN flutter build web --release || flutter build web --release --no-tree-shake-icons

FROM nginx:alpine
COPY stardest-nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/build/web /usr/share/nginx/html
EXPOSE 3000
`;
    const dockerfilePath = path.join(dir, 'Dockerfile');
    fs.writeFileSync(dockerfilePath, dockerfile);
    console.log(`[Flutter] Dockerfile generado (Flutter ${flutterVersion})`);
    return dockerfilePath;
}

// Escribe el Dockerfile de un servidor Dart y devuelve su ruta
function writeDartServerDockerfile(dir, entry) {
    if (!fs.existsSync(path.join(dir, '.dockerignore'))) {
        fs.writeFileSync(path.join(dir, '.dockerignore'), '.git\n.dart_tool\n');
    }
    // Se copia el código fuente a la imagen final para que funcionen los archivos
    // (estáticos, plantillas) que el servidor lea en tiempo de ejecución.
    const dockerfile = `FROM dart:stable AS build
WORKDIR /app
COPY pubspec.* ./
RUN dart pub get || true
COPY . .
RUN dart pub get
RUN mkdir -p /out && dart compile exe ${entry} -o /out/server

FROM scratch
COPY --from=build /runtime/ /
COPY --from=build /app/ /app/
COPY --from=build /out/server /server
WORKDIR /app
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
CMD ["/server"]
`;
    const dockerfilePath = path.join(dir, 'Dockerfile');
    fs.writeFileSync(dockerfilePath, dockerfile);
    console.log(`[Dart] Dockerfile generado (entrada: ${entry})`);
    return dockerfilePath;
}

// Flutter compila con mucha RAM: un solo build a la vez, los demás esperan en cola
let flutterBuildQueue = Promise.resolve();
let flutterQueued = 0;
function runExclusiveFlutterBuild(subdomain, task) {
    if (flutterQueued > 0) {
        console.log(`[Flutter] ${subdomain} en cola (${flutterQueued} antes)`);
        deployLog(subdomain, 'info', `Build de Flutter en cola: hay ${flutterQueued} antes`);
    }
    flutterQueued++;
    const run = flutterBuildQueue.then(task);
    flutterBuildQueue = run.catch(() => {}).finally(() => { flutterQueued--; });
    return run;
}

// rootDir: carpeta del repo a desplegar ('.', 'backend', 'apps/web'…). null = deploy anterior
// al Directorio raíz: raíz del repo con la detección automática de siempre.
// opts.memoryMb: memoria pedida (solo usuarios con Espacio; sin ella se reutiliza la del deploy actual)
async function deployApp(repoUrl, subdomain, branch, userId = 'anonymous', userEmail = 'anonymous', rootDir = null, opts = {}) {
    // Única fuente de las variables: el formulario, el Redeploy y el webhook ya no las pasan
    const userEnv = getDeployEnv(subdomain);
    const tempDir = path.join(__dirname, 'temp');
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir);

    // clonePath: el repo completo. repoPath: la carpeta que se despliega (= clonePath si es '.');
    // desde que se resuelve, la detección de stack, el Dockerfile y el contexto del build usan solo repoPath
    const clonePath = path.join(tempDir, subdomain);
    let repoPath = clonePath;
    const explicitRoot = rootDir !== null && rootDir !== undefined;
    if (explicitRoot) rootDir = normalizeRootDir(rootDir);
    const imageName = `user-app-${subdomain.toLowerCase()}`;

    try {
        // Espacio del usuario: suspensión, deploys y RAM se comprueban antes de clonar.
        // Pasa también por aquí el webhook, así que un espacio suspendido no se redespliega solo.
        const spacePlan = await spaceDeployPlan(userId, subdomain, opts.memoryMb);
        if (spacePlan) deployLog(subdomain, 'info', `Espacio: ${spacePlan.memoryMb} MB de RAM para este deploy`);

        console.log(`-------------------------------------------`);
        console.log(`Iniciando despliegue para: ${subdomain}`);
        console.log(`Repositorio: ${repoUrl}`);
        console.log(`Rama: ${branch || 'default'}`);
        console.log(`-------------------------------------------`);

        console.log(`Clonando ${repoUrl}...`);
        deployLog(subdomain, 'info', `Clonando repositorio...`);
        if (fs.existsSync(clonePath)) {
            console.log(`Limpiando directorio temporal anterior...`);
            fs.rmSync(clonePath, { recursive: true, force: true });
        }

        const cloneOptions = ['--depth', '1', '--recurse-submodules'];
        if (branch) {
            cloneOptions.push('--branch', branch);
            console.log(`Descargando la rama específica: ${branch}`);
        } else {
            console.log(`Descargando la rama por defecto (main/master)`);
        }
        deployLog(subdomain, 'info', `Rama: ${branch || 'default'}`);

        let cloneUrl = repoUrl;
        const userGithubToken = getUserToken(userId);
        if (userGithubToken) {
            try {
                const urlObj = new URL(repoUrl);
                if (urlObj.hostname === 'github.com') {
                    urlObj.username = userGithubToken;
                    cloneUrl = urlObj.toString();
                    console.log(`[Clone] Usando token de GitHub para clone privado`);
                }
            } catch (e) {}
        }

        try {
            await git.clone(cloneUrl, clonePath, cloneOptions);
        } catch (cloneError) {
            const msg = cloneError.message || '';
            const isAuthError = /Authentication failed|could not read Username|Repository not found|invalid credentials|\b403\b|\b401\b/.test(msg);

            if (isAuthError && userGithubToken) {
                console.warn(`[Clone] Token de GitHub inválido o expirado para userId ${userId}. Eliminando...`);
                deleteUserToken(userId);
                throw new Error(
                    'TOKEN_GITHUB_INVALIDO: Tu token de GitHub expiró o fue revocado. ' +
                    'Ve al Dashboard → "Repositorios privados" y vuelve a conectar tu cuenta.'
                );
            }

            throw cloneError;
        }

        // A partir de aquí todo trabaja dentro de la carpeta elegida
        repoPath = resolveAppDir(clonePath, explicitRoot ? rootDir : '.');
        if (explicitRoot) deployLog(subdomain, 'info', `Directorio raíz: ${rootDir}`);

        const hasDockerfile = fs.existsSync(path.join(repoPath, 'Dockerfile'));
        const nextConfigFileNames = ['next.config.js', 'next.config.ts', 'next.config.mjs'];
        const existingNextConfig = nextConfigFileNames.find(f => fs.existsSync(path.join(repoPath, f)));
        const packageJsonPath = path.join(repoPath, 'package.json');

        const possibleReqPaths = [
            path.join(repoPath, 'requirements.txt'),
            path.join(repoPath, 'app', 'requirements.txt'),
            path.join(repoPath, 'backend', 'requirements.txt'),
            path.join(repoPath, 'api', 'requirements.txt')
        ];
        const requirementsPath = possibleReqPaths.find(p => fs.existsSync(p));

        let isNextJs = !!existingNextConfig;
        let isVite = false;
        let isPython = !!requirementsPath;
        let isNode = fs.existsSync(packageJsonPath);
        const dartProject = detectDartProject(repoPath);
        const isFlutter = dartProject?.kind === 'flutter';
        const isDart = dartProject?.kind === 'dart';
        const hasIndexHtml = fs.existsSync(path.join(repoPath, 'index.html'));
        const hasPhpFiles = fs.readdirSync(repoPath).some(f => f.endsWith('.php'));

        if (!isNextJs && isNode) {
            try {
                const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
                isNextJs = !!(pkg.dependencies?.next || pkg.devDependencies?.next);
                isVite = !!(pkg.dependencies?.vite || pkg.devDependencies?.vite);
            } catch (e) {
                console.warn('No se pudo leer package.json:', e.message);
            }
        }

        const getNextVersion = (pkgPath) => {
            try {
                const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
                const ver = pkg.dependencies?.next || pkg.devDependencies?.next || '';
                const match = ver.match(/(\d+)/);
                return match ? parseInt(match[1]) : 13;
            } catch {
                return 13;
            }
        };

        // Detectar si hay un docker-compose.yml en la raíz con uno o más servicios de app
        // (compose puede ser null — resolveMultiServiceDeploy también busca carpetas huérfanas sin él)
        const { compose, reason: composeProblem } = readRepoCompose(repoPath);
        if (composeProblem) {
            deployLog(subdomain, 'info', `⚠ ${composeProblem}. Se ignora el compose y se usa detección por stack.`);
        } else if (compose) {
            const notice = composeServicesNotice(compose);
            if (notice) deployLog(subdomain, 'info', notice);
        }
        // Con Directorio raíz elegido y una app en esa carpeta, se despliega esa app: sus subcarpetas
        // con Dockerfile ya no la reemplazan. Los deploys anteriores (sin rootDir) siguen igual.
        const skipOrphans = explicitRoot && dirIsProject(repoPath);
        const deployPlan = resolveMultiServiceDeploy(repoPath, compose, { skipOrphans });
        if (skipOrphans) {
            const others = findOrphanCandidates(repoPath);
            if (others.length) {
                const where = (d) => (rootDir === '.' ? d : `${rootDir}/${d}`);
                deployLog(subdomain, 'info', `Este repo tiene más apps (${others.map(d => where(d) + '/').join(', ')}). `
                    + `Para desplegarlas, crea otro deploy con Directorio raíz = ${where(others[0])}`);
            }
        }

        // Compose inservible y nada más que desplegar: error claro en vez de dejar que Buildpacks falle sin explicación
        const BUILDPACK_MARKERS = ['go.mod', 'Gemfile', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Cargo.toml', 'composer.json',
            'Procfile', 'project.toml', 'setup.py', 'Pipfile', 'pyproject.toml'];
        const hasOtherStack = hasDockerfile || isNextJs || isVite || isPython || isNode || dartProject || hasIndexHtml || hasPhpFiles
            || BUILDPACK_MARKERS.some(f => fs.existsSync(path.join(repoPath, f)))
            || fs.readdirSync(repoPath).some(f => /\.(csproj|fsproj)$/.test(f));
        if (composeProblem && !deployPlan && !hasOtherStack) {
            // composeProblem ya nombra el archivo: "docker-compose.yml está vacío", "YAML inválido en ..."
            const msg = `No se pudo desplegar: ${composeProblem} y no se detectó otro tipo de proyecto.`;
            deployLog(subdomain, 'error', `❌ ${msg}`);
            throw new Error(msg);
        }
        if (!deployPlan && !hasOtherStack) {
            const msg = `No se detectó ningún proyecto desplegable en "${explicitRoot ? rootDir : '.'}"`;
            deployLog(subdomain, 'error', `❌ ${msg}`);
            throw new Error(msg);
        }

        // PASO 3 — Detectar base de datos (la provisión ocurre más abajo, salvo en modo dual)
        const dbType = detectDatabase(repoPath);

        if (deployPlan && deployPlan.mode === 'dual') {
            return await deployDualService(deployPlan, subdomain, branch, repoUrl, userId, userEmail, dbType, repoPath, explicitRoot ? rootDir : null, spacePlan);
        }

        // Si es modo 'single', adaptar a la variable monorepoApp existente para no romper monorepo-compose.md
        let monorepoApp = null;
        if (deployPlan && deployPlan.mode === 'single' && deployPlan.services[0]) {
            const svc = deployPlan.services[0];

            if (fs.existsSync(svc.dockerfilePath)) {
                console.log(`[Compose] App detectada: servicio "${svc.name}" (${svc.fromCompose ? 'compose' : 'huérfano'})`);
                console.log(`[Compose] Build context: ${svc.buildContext}, Dockerfile: ${path.basename(svc.dockerfilePath)}`);

                monorepoApp = {
                    serviceName: svc.name,
                    buildContext: svc.buildContext,
                    dockerfilePath: svc.dockerfilePath,
                    port: svc.port,
                    serviceConfig: svc.config,
                };
            }
        }

        let dbCredentials = null;

        if (dbType) {
            console.log(`[DB] Base de datos detectada: ${dbType}`);
            const sqlSearchPath = monorepoApp ? monorepoApp.buildContext : repoPath;
            dbCredentials = await provisionDatabase(subdomain, dbType, sqlSearchPath, userId);
            console.log(`[DB] Credenciales listas para ${subdomain}`);
        }

        // Detectar puerto del repo
        let appPort = monorepoApp?.port || detectPort(repoPath, compose);
        // Stacks cuyo Dockerfile generado fija el puerto (nginx, Flutter, Python, PHP): ahí el PORT del usuario no lo cambia
        let portFixedByStarDest = false;
        if (!appPort) {
            if (isNextJs)      appPort = '3000';
            else if (isVite)   appPort = '3000';
            else if (isPython) appPort = '3000';
            else if (isNode)   appPort = '3000';
            else               appPort = '3000';
        }
        console.log(`[Port] Puerto final para ${subdomain}: ${appPort}`);

        if (hasDockerfile || monorepoApp) {
            console.log(monorepoApp
                ? `Monorepo detectado. Usando Dockerfile en ${monorepoApp.buildContext}...`
                : `Dockerfile detectado. Usando build tradicional...`);
            deployLog(subdomain, 'info', `Stack detectado: ${monorepoApp ? 'Monorepo (Dockerfile)' : 'Dockerfile propio'}`);

            const buildContext = monorepoApp ? monorepoApp.buildContext : repoPath;
            const dockerfileFullPath = monorepoApp ? monorepoApp.dockerfilePath : path.join(repoPath, 'Dockerfile');
            const dockerfileName = path.basename(dockerfileFullPath);

            // Asegurar que el Dockerfile copie el código fuente antes de buildear
            ensureDockerfileCopiesSource(dockerfileFullPath);
            applyBuildEnvMarker(dockerfileFullPath, userEnv);

            const stream = await docker.buildImage(
                { context: buildContext, src: ['.'] },
                { t: imageName, dockerfile: dockerfileName, buildargs: buildArgsFor(dockerfileFullPath, userEnv) }
            );
            deployLog(subdomain, 'info', `Construyendo imagen Docker...`);
            await runDockerBuild(stream, subdomain);

        // Flutter/Dart van antes de Next/Node: un proyecto Flutter con package.json en la
        // raíz (p. ej. para Firebase Functions) se desplegaría como Node y fallaría.
        } else if (dartProject?.kind === 'unsupported') {
            throw new Error(dartProject.reason);

        } else if (isFlutter) {
            if (!fs.existsSync(path.join(repoPath, 'lib', 'main.dart'))) {
                throw new Error('Proyecto Flutter sin lib/main.dart: parece un paquete o plugin, no una app que se pueda desplegar.');
            }
            console.log(`Proyecto Flutter detectado. Generando Dockerfile con nginx...`);
            deployLog(subdomain, 'info', `Stack detectado: Flutter Web`);
            portFixedByStarDest = true;
            appPort = '3000'; // detectPort corre antes de que exista el Dockerfile generado

            await buildFlutterWithRetry(repoPath, subdomain, async () => {
                const stream = await docker.buildImage({ context: repoPath, src: ['.'] }, { t: imageName, buildargs: buildArgsFor(path.join(repoPath, 'Dockerfile'), userEnv) });
                deployLog(subdomain, 'info', `Construyendo imagen Docker (Flutter puede tardar varios minutos)...`);
                await runDockerBuild(stream, subdomain);
            });

        } else if (isDart) {
            console.log(`Servidor Dart detectado (${dartProject.entry}). Generando Dockerfile...`);
            deployLog(subdomain, 'info', `Stack detectado: Dart (${dartProject.entry})`);
            writeDartServerDockerfile(repoPath, dartProject.entry);
            appPort = '3000';

            const stream = await docker.buildImage({ context: repoPath, src: ['.'] }, { t: imageName, buildargs: buildArgsFor(path.join(repoPath, 'Dockerfile'), userEnv) });
            deployLog(subdomain, 'info', `Construyendo imagen Docker...`);
            await runDockerBuild(stream, subdomain);

        } else if (isNextJs) {
            console.log(`Proyecto Next.js detectado. Generando Dockerfile optimizado...`);
            deployLog(subdomain, 'info', `Stack detectado: Next.js`);
            const nextMajor = getNextVersion(packageJsonPath);
            console.log(`Versión de Next.js detectada: ${nextMajor}.x`);

            let hasStandaloneOutput = false;
            if (existingNextConfig) {
                const content = fs.readFileSync(path.join(repoPath, existingNextConfig), 'utf8');
                if (content.includes('standalone')) {
                    hasStandaloneOutput = true;
                    console.log("Configuración standalone detectada en next.config");
                }
            }

            const needsSwcFix = nextMajor <= 12;
            const nextConfigPath = path.join(repoPath, 'next.config.js');

            if (existingNextConfig && existingNextConfig !== 'next.config.js') {
                fs.renameSync(
                    path.join(repoPath, existingNextConfig),
                    path.join(repoPath, '_original_' + existingNextConfig)
                );
                console.log(`${existingNextConfig} renombrado para evitar conflicto`);
            }

            let webpackSection = '';
            if (needsSwcFix) {
                webpackSection = `
  webpack(config, options) {
    const { webpack } = options;
    const swc05dir = path.dirname(require.resolve('@swc/helpers/package.json'));
    config.plugins.push(
      new webpack.NormalModuleReplacementPlugin(
        /^@swc\\/helpers\\/_\\/_class_private_field_init$/,
        path.join(swc05dir, 'esm', '_class_private_field_init.js')
      ),
      new webpack.NormalModuleReplacementPlugin(
        /^@swc\\/helpers\\/_\\/_class_private_field_get$/,
        path.join(swc05dir, 'esm', '_class_private_field_get.js')
      ),
      new webpack.NormalModuleReplacementPlugin(
        /^@swc\\/helpers\\/_\\/_class_private_field_set$/,
        path.join(swc05dir, 'esm', '_class_private_field_set.js')
      )
    );
    return config;
  },`;
                console.log('Aplicando fix de @swc/helpers para Next.js 12');
            }

            const newNextConfig = `const path = require('path');

/** @type {import('next').NextConfig} */
module.exports = {
  typescript: {
    ignoreBuildErrors: true,
  },
  eslint: {
    ignoreDuringBuilds: true,
  },${webpackSection}
};
`;
            fs.writeFileSync(nextConfigPath, newNextConfig);
            console.log('next.config.js generado (typescript y eslint errors ignorados)');

            let runnerStage;
            if (hasStandaloneOutput) {
                runnerStage = `FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
EXPOSE 3000
ENV PORT=3000
CMD ["node", "server.js"]`;
            } else {
                runnerStage = `FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
EXPOSE 3000
ENV PORT=3000
CMD ["npm", "start"]`;
            }

            const dockerfile = `FROM node:20-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm install --legacy-peer-deps

FROM node:20-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
${buildEnvLines(userEnv)}
RUN npm run build

${runnerStage}
`;
            fs.writeFileSync(path.join(repoPath, 'Dockerfile'), dockerfile);
            console.log(`Dockerfile generado (modo: ${hasStandaloneOutput ? 'standalone' : 'npm start'})`);
            const stream = await docker.buildImage({ context: repoPath, src: ['.'] }, { t: imageName, buildargs: buildArgsFor(path.join(repoPath, 'Dockerfile'), userEnv) });
            deployLog(subdomain, 'info', `Construyendo imagen Docker...`);
            await runDockerBuild(stream, subdomain);

        } else if (isVite) {
            console.log(`Proyecto Vite/React detectado. Generando Dockerfile con Nginx...`);
            deployLog(subdomain, 'info', `Stack detectado: Vite/React`);
            portFixedByStarDest = true;
            const dockerfile = `FROM node:20-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm install --legacy-peer-deps && npm install react-is --legacy-peer-deps
COPY . .
${buildEnvLines(userEnv)}
RUN npm run build

FROM nginx:alpine
RUN echo 'server { listen ${appPort}; location / { root /usr/share/nginx/html; index index.html; try_files $uri $uri/ /index.html; } }' > /etc/nginx/conf.d/default.conf
COPY --from=builder /app/dist /usr/share/nginx/html
EXPOSE ${appPort}
`;
            fs.writeFileSync(path.join(repoPath, 'Dockerfile'), dockerfile);
            console.log('Dockerfile de Nginx generado exitosamente.');
            const stream = await docker.buildImage({ context: repoPath, src: ['.'] }, { t: imageName, buildargs: buildArgsFor(path.join(repoPath, 'Dockerfile'), userEnv) });
            deployLog(subdomain, 'info', `Construyendo imagen Docker...`);
            await runDockerBuild(stream, subdomain);

        } else if (isPython) {
            console.log(`Proyecto Python detectado. Escaneando código y dependencias...`);
            deployLog(subdomain, 'info', `Stack detectado: Python`);
            portFixedByStarDest = true;
            const reqText = readTextFileSafe(requirementsPath);
            const reqContent = reqText.toLowerCase();
            let linuxDeps = [];
            if (reqContent.includes('pyodbc')) linuxDeps.push('unixodbc', 'unixodbc-dev', 'g++');
            if (reqContent.includes('psycopg2')) linuxDeps.push('libpq-dev', 'gcc');
            if (reqContent.includes('mysqlclient')) linuxDeps.push('default-libmysqlclient-dev', 'gcc');

            let aptGetCommand = "";
            if (linuxDeps.length > 0) {
                const uniqueDeps = [...new Set(linuxDeps)].join(' ');
                aptGetCommand = `RUN apt-get update && apt-get install -y ${uniqueDeps} && rm -rf /var/lib/apt/lists/*\n`;
                console.log(`Bases de datos detectadas. Se instalarán: ${uniqueDeps}`);
            }

            const entry = detectPythonEntrypoint(repoPath, reqText, appPort);
            // El puerto real puede venir del código (ej. socketio.run(..., port=5000));
            // el label de Traefik se arma más abajo leyendo appPort.
            appPort = String(entry.port);
            console.log(`[Python] Framework: ${entry.framework} → CMD ${entry.cmd.join(' ')} (puerto ${appPort})`);
            deployLog(subdomain, 'info', `Framework Python: ${entry.framework} → ${entry.cmd.join(' ')} (puerto ${appPort})`);

            const pipExtra = entry.extraPip.length
                ? `RUN pip install --no-cache-dir ${entry.extraPip.map(p => `"${p}"`).join(' ')}\n`
                : '';

            const reqRelativePath = path.relative(repoPath, requirementsPath).replace(/\\/g, '/');
            const dockerfile = `FROM python:3.11-slim
WORKDIR /app
ENV PYTHONUNBUFFERED=1 HOST=0.0.0.0 PORT=${appPort}
${aptGetCommand}COPY ${reqRelativePath} ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt
${pipExtra}COPY . .
EXPOSE ${appPort}
CMD ${JSON.stringify(entry.cmd)}
`;
            fs.writeFileSync(path.join(repoPath, 'Dockerfile'), dockerfile);
            console.log(`Dockerfile de Python (${entry.framework}) generado exitosamente.`);
            const stream = await docker.buildImage({ context: repoPath, src: ['.'] }, { t: imageName, buildargs: buildArgsFor(path.join(repoPath, 'Dockerfile'), userEnv) });
            deployLog(subdomain, 'info', `Construyendo imagen Docker...`);
            await runDockerBuild(stream, subdomain);

        } else if (isNode) {
            console.log(`Proyecto Node.js detectado. Generando Dockerfile estándar...`);
            deployLog(subdomain, 'info', `Stack detectado: Node.js`);
            const nodeVersion = detectNodeVersion(repoPath);
            console.log(`[Node] Versión de imagen seleccionada: node:${nodeVersion}-slim`);
            const dockerfile = `FROM node:${nodeVersion}-slim
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
EXPOSE ${appPort}
ENV PORT=${appPort}
CMD ["npm", "start"]
`;
            fs.writeFileSync(path.join(repoPath, 'Dockerfile'), dockerfile);
            console.log('Dockerfile para Node.js generado exitosamente.');
            const stream = await docker.buildImage({ context: repoPath, src: ['.'] }, { t: imageName, buildargs: buildArgsFor(path.join(repoPath, 'Dockerfile'), userEnv) });
            deployLog(subdomain, 'info', `Construyendo imagen Docker...`);
            await runDockerBuild(stream, subdomain);

        } else if (hasIndexHtml) {
            console.log(`Sitio estático detectado (index.html). Generando Dockerfile con Nginx...`);
            deployLog(subdomain, 'info', `Stack detectado: Sitio estático`);
            portFixedByStarDest = true;
            const dockerfile = `FROM nginx:alpine
RUN printf 'server {\\nlisten ${appPort};\\nroot /usr/share/nginx/html;\\nindex index.html;\\nlocation / {\\ntry_files $uri $uri/ /index.html;\\n}\\n}\\n' > /etc/nginx/conf.d/default.conf
COPY . /usr/share/nginx/html
EXPOSE ${appPort}
`;
            fs.writeFileSync(path.join(repoPath, 'Dockerfile'), dockerfile);
            console.log('Dockerfile estático de Nginx generado exitosamente.');
            const stream = await docker.buildImage({ context: repoPath, src: ['.'] }, { t: imageName, buildargs: buildArgsFor(path.join(repoPath, 'Dockerfile'), userEnv) });
            deployLog(subdomain, 'info', `Construyendo imagen Docker...`);
            await runDockerBuild(stream, subdomain);

        } else if (hasPhpFiles) {
            console.log('Proyecto PHP plano detectado. Generando Dockerfile con Apache...');
            deployLog(subdomain, 'info', `Stack detectado: PHP`);
            portFixedByStarDest = true;
            const dockerfile = `FROM php:8.2-apache
RUN docker-php-ext-install pdo pdo_mysql mysqli
RUN sed -i "s/80/${appPort}/g" /etc/apache2/ports.conf /etc/apache2/sites-enabled/000-default.conf
COPY . /var/www/html/
EXPOSE ${appPort}
`;
            fs.writeFileSync(path.join(repoPath, 'Dockerfile'), dockerfile);
            console.log('Dockerfile PHP/Apache generado exitosamente.');
            const stream = await docker.buildImage({ context: repoPath, src: ['.'] }, { t: imageName, buildargs: buildArgsFor(path.join(repoPath, 'Dockerfile'), userEnv) });
            deployLog(subdomain, 'info', `Construyendo imagen Docker...`);
            await runDockerBuild(stream, subdomain);

        } else {
            console.log(`No hay Dockerfile, Next.js, Vite ni Python. Usando Buildpacks...`);
            deployLog(subdomain, 'info', `Stack detectado: Buildpacks (fallback)`);
            const absoluteRepoPath = path.resolve(repoPath);
            const containerId = os.hostname();

            const packCommand = `docker run --rm \
                -v /var/run/docker.sock:/var/run/docker.sock \
                --volumes-from ${containerId} \
                -w "${absoluteRepoPath}" \
                -e DOCKER_API_VERSION=1.44 \
                -e PORT=3000 \
                -e NODE_ENV=production \
                -e NODE_OPTIONS="--max-old-space-size=2048" \
                buildpacksio/pack:latest \
                build "${imageName}" \
                --builder paketobuildpacks/builder-jammy-base`;

            deployLog(subdomain, 'info', `Construyendo con Buildpacks...`);
            await new Promise((resolve, reject) => {
                const packProcess = exec(packCommand, (error, stdout, stderr) => {
                    if (error) {
                        console.log("--- ERROR DETALLADO DE BUILDPACKS ---");
                        console.log(stdout);
                        console.log(stderr);
                        return reject(new Error(`Fallo Buildpacks: ${stderr || error.message}`));
                    }
                    resolve();
                });
                packProcess.stdout.pipe(process.stdout);
                packProcess.stderr.pipe(process.stderr);
                packProcess.stdout.on('data', chunk => {
                    const msg = chunk.toString().trim();
                    if (msg) deployLog(subdomain, 'build', msg);
                });
                packProcess.stderr.on('data', chunk => {
                    const msg = chunk.toString().trim();
                    if (msg) deployLog(subdomain, 'build', msg);
                });
            });
        }

        // Almacenamiento persistente: rutas del registro (las sugeridas solo se proponen).
        // Antes de quitar el contenedor anterior: si falla, la app que corre no se toca
        recordSuggestions(subdomain, userId, suggestMountPaths({
            dockerfilePath: monorepoApp ? monorepoApp.dockerfilePath : path.join(repoPath, 'Dockerfile'),
            serviceConfig: monorepoApp?.serviceConfig || (compose ? findAppServices(compose)[0]?.config : null),
        }));
        const storage = await deployMounts(subdomain, userId);

        console.log(`Limpiando versiones anteriores...`);
        // También los de modo doble: al cambiar el Directorio raíz, un deploy frontend+backend
        // puede pasar a ser uno solo, y sus routers de Traefik seguirían respondiendo
        const containers = await docker.listContainers({ all: true });
        for (const suffix of ['', '-backend', '-frontend']) {
            const existing = containers.find(c => c.Names.includes(`/container-${subdomain}${suffix}`));
            if (existing) await docker.getContainer(existing.Id).remove({ force: true });
        }

        console.log(`Lanzando contenedor en la red de Traefik...`);
        deployLog(subdomain, 'info', `Lanzando contenedor...`);

        let dbEnv = [];
        if (dbCredentials) {
            if (dbCredentials.dbType === 'mysql') {
                dbEnv = [
                    `MYSQLHOST=${dbCredentials.dbHost}`,
                    `MYSQLPORT=${dbCredentials.dbPort}`,
                    `MYSQLDATABASE=${dbCredentials.dbName}`,
                    `MYSQLUSER=${dbCredentials.dbUser}`,
                    `MYSQLPASSWORD=${dbCredentials.dbPassword}`,
                    `DATABASE_URL=mysql://${dbCredentials.dbUser}:${dbCredentials.dbPassword}@${dbCredentials.dbHost}:${dbCredentials.dbPort}/${dbCredentials.dbName}`,
                ];
            } else {
                dbEnv = [
                    `PGHOST=${dbCredentials.dbHost}`,
                    `PGPORT=${dbCredentials.dbPort}`,
                    `PGDATABASE=${dbCredentials.dbName}`,
                    `PGUSER=${dbCredentials.dbUser}`,
                    `PGPASSWORD=${dbCredentials.dbPassword}`,
                    `DATABASE_URL=postgresql://${dbCredentials.dbUser}:${dbCredentials.dbPassword}@${dbCredentials.dbHost}:${dbCredentials.dbPort}/${dbCredentials.dbName}?sslmode=disable`,
                    `PGSSLMODE=disable`,
                ];
            }

            // Variables específicas detectadas del docker-compose.yml original del repo
            // (un servicio huérfano —carpeta con Dockerfile— puede llegar aquí sin compose)
            if (monorepoApp) {
                const composeServices = compose?.services || {};
                const dbServiceName = Object.keys(composeServices).find(name => {
                    const svc = composeServices[name];
                    return isInfraService(name, svc) && (svc.image || '').toLowerCase().includes(dbCredentials.dbType);
                });
                const mappedEnv = mapAppEnvToDbCredentials(monorepoApp.serviceConfig, dbServiceName, dbCredentials);
                dbEnv = [...dbEnv, ...mappedEnv];
                console.log(`[Compose] Variables de entorno mapeadas: ${mappedEnv.join(', ')}`);
            }
        }

        // Dominios personalizados vinculados a este subdominio: un router de
        // Traefik por dominio, con TLS/Let's Encrypt, apuntando al mismo
        // service que ya expone el router de {subdomain}.stardest.com.
        const customDomains = readCustomDomains();
        // Solo los verificados (los de Espacios piden un TXT; los de antes no tienen el campo y valen)
        const userCustomDomains = Object.entries(customDomains)
            .filter(([, v]) => v.subdomain === subdomain && v.verified !== false)
            .map(([domain]) => domain);

        const customDomainLabels = {};
        userCustomDomains.forEach((domain, i) => {
            const routerName = `${subdomain}-custom-${i}`;
            customDomainLabels[`traefik.http.routers.${routerName}.rule`]             = `Host(\`${domain}\`)`;
            customDomainLabels[`traefik.http.routers.${routerName}.entrypoints`]      = 'websecure';
            customDomainLabels[`traefik.http.routers.${routerName}.tls`]              = 'true';
            customDomainLabels[`traefik.http.routers.${routerName}.tls.certresolver`] = 'letsencrypt';
            customDomainLabels[`traefik.http.routers.${routerName}.service`]          = subdomain;
            customDomainLabels[`traefik.http.routers.${routerName}.priority`]         = '20';
        });

        // PORT del usuario: Traefik apunta a ese puerto, si la aplicación es la que lo lee
        const userPort = userEnv.find(v => v.key === 'PORT');
        if (userPort && /^\d{2,5}$/.test(userPort.value) && userPort.value !== String(appPort)) {
            if (portFixedByStarDest) {
                deployLog(subdomain, 'info', `PORT=${userPort.value} se ignora para el enrutamiento: este stack escucha en el ${appPort}`);
            } else {
                appPort = String(userPort.value);
                console.log(`[Port] ${subdomain}: se usa el PORT del usuario (${appPort})`);
            }
        }

        const container = await docker.createContainer({
            Image: imageName,
            name: `container-${subdomain}`,
            Env: mergeEnv(dbEnv, userEnv, subdomain),
            Labels: {
                "traefik.enable": "true",
                [`traefik.http.routers.${subdomain}.rule`]: `Host(\`${subdomain}.stardest.com\`)`,
                [`traefik.http.routers.${subdomain}.entrypoints`]: "web",
                [`traefik.http.services.${subdomain}.loadbalancer.server.port`]: appPort,
                "deploy.port": appPort,
                "deploy.branch": branch || "main",
                "deploy.repo": repoUrl,
                // Solo si se eligió: sin la etiqueta, Redeploy y webhook mantienen la detección de antes
                ...(explicitRoot ? { "deploy.rootDir": rootDir } : {}),
                "deploy.timestamp": new Date().toISOString(),
                "deploy.userId": userId,
                "deploy.userEmail": userEmail,
                ...(dbCredentials ? {
                    "deploy.db.type":       dbCredentials.dbType,
                    "deploy.db.host":       dbCredentials.dbHost,
                    "deploy.db.port":       dbCredentials.dbPort,
                    "deploy.db.name":       dbCredentials.dbName,
                    "deploy.db.user":       dbCredentials.dbUser,
                    "deploy.db.password":   dbCredentials.dbPassword,
                    "deploy.db.adminerUrl": dbCredentials.adminerUrl,
                } : {}),
                ...customDomainLabels,
                ...(spacePlan ? spaceContainerLimits(spacePlan.memoryMb).labels : {}),
                ...storage.labels,
            },
            HostConfig: {
                NetworkMode: "deploys_internal_network",
                RestartPolicy: { Name: "always" },
                Privileged: true,
                // Espacio: tope de memoria, sin swap, PIDs y CPU limitados, sin Privileged
                ...(spacePlan ? spaceContainerLimits(spacePlan.memoryMb).host : {}),
                ...(storage.Mounts.length ? { Mounts: storage.Mounts } : {}),
            }
        });

        // Espacio con bases propias: la app entra también a su red privada para alcanzarlas
        if (spacePlan) await attachToSpaceNetwork(userId, container.id).catch(e => console.warn(`[Spaces] red privada: ${e.message}`));
        await container.start();

        // Correr migraciones si el repo tiene ORM
        const migrationSearchPath = monorepoApp ? monorepoApp.buildContext : repoPath;
        const migrationCmd = detectMigrationCommand(repoPath, migrationSearchPath);
        if (migrationCmd && dbCredentials) {
            await runMigrations(`container-${subdomain}`, migrationCmd.cmd);
        }

        console.log(`✓ Despliegue exitoso: ${subdomain}.stardest.com`);
        return `http://${subdomain}.stardest.com`;

    } catch (error) {
        console.error("Error durante el despliegue:", error.message);
        throw error;
    }
}

// ==========================================
// --- RUTAS DE LA API ---
// ==========================================

// 1a. Stream de logs en tiempo real (SSE) para un deploy en curso.
// requireAuth: los logs de build pueden filtrar detalles del repo/errores,
// así que solo el usuario autenticado que dispara el deploy puede escucharlos
// (EventSource no puede mandar headers custom, pero sí manda la cookie
// auth_token automáticamente en same-origin, así que requireAuth funciona igual).
app.get('/deploy-logs/:subdomain', requireAuth, (req, res) => {
    const { subdomain } = req.params;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // desactivar buffering en nginx/traefik
    res.flushHeaders();

    if (!deployLogClients.has(subdomain)) {
        deployLogClients.set(subdomain, new Set());
    }
    deployLogClients.get(subdomain).add(res);

    // Ping cada 15s para mantener la conexión viva (Cloudflare corta SSE idle)
    const ping = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (e) {}
    }, 15000);

    req.on('close', () => {
        clearInterval(ping);
        const clients = deployLogClients.get(subdomain);
        if (clients) {
            clients.delete(res);
            if (clients.size === 0) deployLogClients.delete(subdomain);
        }
    });
});

// 1. Despliegue Manual
app.post('/deploy', requireAuth, async (req, res) => {
    const { repoUrl, subdomain, branch, env } = req.body;
    if (!repoUrl || !subdomain) return res.status(400).send("Faltan datos: repoUrl o subdomain");

    const userId = req.user.id || 'anonymous';
    const userEmail = req.user.email || 'anonymous';

    // Variables: solo se reemplazan si llegan en la petición. El Redeploy no las manda y
    // conserva las guardadas; deployApp las lee del almacén.
    let userEnv = null;
    if (Array.isArray(env)) {
        userEnv = envFromBody(env);
        const problems = validateEnv(userEnv);
        if (problems.length) return res.status(400).json({ status: 'error', details: problems[0] });
    }

    // Directorio raíz: se valida antes de clonar o construir nada
    let rootDir = null;
    if (req.body.rootDir !== undefined && req.body.rootDir !== null) {
        try { rootDir = normalizeRootDir(req.body.rootDir); }
        catch (e) { return res.status(400).json({ status: 'error', error: e.message, details: e.message }); }
    }

    // Rutas persistentes del formulario: se suman a las que ya tenía el deploy (el formulario no las quita)
    let volumePaths = null;
    if (Array.isArray(req.body.volumes) && req.body.volumes.length) {
        try {
            const current = getMounts(subdomain, userId).map(m => m.path);
            const extra = req.body.volumes.filter(p => {
                try { return !current.includes(normalizeMountPath(p)); } catch { return true; }   // inválida: que la rechace la validación
            });
            volumePaths = validateMountPaths([...current, ...extra]);
        } catch (e) {
            return res.status(400).json({ status: 'error', error: e.message, details: e.message });
        }
    }

    // Un subdominio ajeno no se puede pisar: además de su app, se usarían sus variables guardadas
    const ownContainers = await docker.listContainers({ all: true });
    const subdomainNames = [`/container-${subdomain}`, `/container-${subdomain}-backend`, `/container-${subdomain}-frontend`];
    const taken = ownContainers.find(c =>
        c.Names.some(n => subdomainNames.includes(n)) &&
        c.Labels['deploy.userId'] !== String(userId));
    if (taken) return res.status(403).json({ status: 'error', code: 'SUBDOMAIN_TAKEN', details: 'Ese subdominio pertenece a otro usuario' });

    // Redeploy sin rootDir (botón del Dashboard): el que ya tenía. Sin etiqueta = deploy anterior
    // a esta función, que sigue con la detección automática de siempre.
    if (rootDir === null) {
        const current = ownContainers.find(c => c.Names.some(n => subdomainNames.includes(n)) && c.Labels['deploy.rootDir']);
        if (current) {
            try { rootDir = normalizeRootDir(current.Labels['deploy.rootDir']); } catch { rootDir = null; }
        }
    }
    // Variables guardadas de otro usuario sin contenedor (p. ej. su primer deploy falló): no se heredan
    const storedEnv = readEnvStore()[subdomain];
    if (storedEnv && storedEnv.userId !== String(userId)) deleteDeployEnv(subdomain);

    const actualBranch = branch || 'main';

    // Pausa de mantenimiento desde la Console: el admin sí puede desplegar
    if (deploysPaused && !isAdminUser(req.user)) {
        return res.status(503).json({
            status: 'error',
            code: 'MAINTENANCE',
            details: 'StarDest está en mantenimiento. Intenta de nuevo en unos minutos.',
        });
    }

    // Espacio: memoria pedida para este deploy (MB, entero). Sin ella, la del deploy actual o 256.
    let memoryMb;
    if (req.body.memoryMb !== undefined && req.body.memoryMb !== null && req.body.memoryMb !== '') {
        memoryMb = Number(req.body.memoryMb);
        if (!Number.isInteger(memoryMb) || memoryMb < 1 || memoryMb > 65536) {
            return res.status(400).json({ status: 'error', details: 'Memoria inválida: escribe un número entero de MB' });
        }
    }
    // Usuario con espacio: suspendido, sin deploys libres o sin RAM → se avisa antes de clonar nada
    try {
        await spaceDeployPlan(userId, subdomain, memoryMb);
    } catch (e) {
        return res.status(e.status || 400).json({ status: 'error', code: 'SPACE_LIMIT', details: e.message });
    }

    // Nadie tiene límite de proyectos activos. El admin (ADMIN_GITHUB_IDS, sesión de GitHub)
    // tampoco tiene el de deploys por hora ni simultáneos.
    const unlimited = isAdminUser(req.user);

    const rateCheck = unlimited ? { allowed: true } : canDeploy(userId);
    if (!rateCheck.allowed) {
        logger.warn({
            event: 'deploy_rate_limited',
            userId: req.user?.id,
            subdomain,
            code: rateCheck.code,
            ip: getIP(req)
        }, 'Deploy bloqueado por rate limit');
        return res.status(429).json({ status: 'error', code: rateCheck.code, details: rateCheck.reason });
    }

    logger.info({
        event: 'deploy_start',
        userId: req.user?.id,
        subdomain,
        repoUrl,
        branch: branch || 'default',
        ip: getIP(req)
    }, 'Deploy iniciado');
    recordDeployEvent('start', { subdomain, userId, userEmail, repoUrl, branch: actualBranch });

    startDeployTracking(userId);
    try {
        if (userEnv) setDeployEnv(subdomain, userId, userEnv);
        if (volumePaths) setMounts(subdomain, userId, volumePaths);
        const url = await deployApp(repoUrl, subdomain, actualBranch, userId, userEmail, rootDir, { memoryMb });
        saveDeployment(repoUrl, actualBranch, subdomain);
        logger.info({
            event: 'deploy_success',
            userId: req.user?.id,
            subdomain,
            ip: getIP(req)
        }, 'Deploy completado');
        recordDeployEvent('success', { subdomain, userId, userEmail, repoUrl });
        emitDeployLog(subdomain, { type: 'done', url, ts: Date.now() });
        res.json({
            status: 'success',
            url: url,
            message: 'Aplicación desplegada exitosamente',
            branch: actualBranch,
            deployedAt: new Date().toISOString()
        });
    } catch (error) {
        logger.error({
            event: 'deploy_error',
            userId: req.user?.id,
            subdomain,
            error: error.message,
            ip: getIP(req)
        }, 'Deploy fallido');
        recordDeployEvent('error', { subdomain, userId, userEmail, repoUrl, error: error.message });
        emitDeployLog(subdomain, { type: 'fail', message: error.message, ts: Date.now() });
        res.status(500).json({ status: 'error', details: error.message });
    } finally {
        endDeployTracking(userId);
    }
});

// GET /deploy-quota — estado del rate limit del usuario autenticado
app.get('/deploy-quota', requireAuth, (req, res) => {
    const userId = req.user.id;
    const now = Date.now();
    const history = (deployHistory.get(userId) || []).filter(t => now - t < ONE_HOUR_MS);
    const concurrent = deployInProgress.get(userId) || 0;

    res.json({
        concurrent,
        hourly: history.length,
        maxConcurrent: MAX_CONCURRENT_DEPLOYS,
        maxHourly: MAX_DEPLOYS_PER_HOUR,
    });
});

// 1b. Listar ramas de un repositorio de GitHub (proxy server-side para evitar
// problemas de CORS/conectividad del navegador hacia api.github.com).
// Si el usuario tiene un token de GitHub guardado, se usa para poder listar
// ramas de repos privados a los que tenga acceso.
app.get('/github/branches', requireAuth, async (req, res) => {
    const { owner, repo } = req.query;
    if (!owner || !repo) {
        return res.status(400).json({ status: 'error', message: 'Faltan owner o repo' });
    }
    const githubToken = getUserToken(req.user.id);
    try {
        const ghRes = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`, {
            headers: {
                'User-Agent': 'StarDest',
                ...(githubToken ? { Authorization: `token ${githubToken}` } : {})
            }
        });
        if (!ghRes.ok) {
            return res.status(ghRes.status).json({ status: 'error', message: 'Repositorio no encontrado o privado' });
        }
        const data = await ghRes.json();
        res.json({ status: 'success', branches: data.map(b => b.name) });
    } catch (error) {
        res.status(502).json({ status: 'error', message: 'No se pudo contactar a GitHub', details: error.message });
    }
});

// 1b'. POST /deploy/inspect — carpetas candidatas para el Directorio raíz, sin clonar:
// lee el árbol del repo con la API de GitHub (con el token del usuario si lo conectó).
// Si algo falla o el árbol viene truncado: { candidates: [] } y el usuario escribe la carpeta.
const INSPECT_IGNORED = new Set(['node_modules', '.git', 'dist', 'build', '.github']);
const INSPECT_MARKERS = new Set(ROOT_DIR_MARKERS);
const FRONTEND_DEPS = ['next', 'nuxt', '@angular/core', '@sveltejs/kit', 'astro', 'vite', 'react-scripts', 'react', 'vue', 'svelte', 'preact', 'solid-js'];
const BACKEND_DEPS = ['@nestjs/core', 'express', 'fastify', 'koa', '@hapi/hapi', 'hono'];
const INSPECT_MAX_BLOBS = 25;

// El mismo límite de ritmo que /deploy no sirve aquí (contaría como deploys hechos): uno propio
const inspectLimiter = rateLimit({
    windowMs: 60 * 1000, max: 20,
    keyGenerator: (req) => (req.user?.id ? `u:${req.user.id}` : ipKeyGenerator(req.headers['cf-connecting-ip'] || req.ip)),
    standardHeaders: true, legacyHeaders: false,
    message: { candidates: [], error: 'Demasiadas consultas, espera un minuto' },
});

async function githubJson(pathname, token) {
    const r = await fetch(`https://api.github.com${pathname}`, {
        headers: {
            'User-Agent': 'StarDest',
            Accept: 'application/vnd.github+json',
            ...(token ? { Authorization: `token ${token}` } : {}),
        },
        signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw new Error(`GitHub respondió ${r.status}`);
    return r.json();
}

// files: Map(nombre → entrada del árbol); contents: { nombre: texto }
function classifyInspectDir(files, contents) {
    let pkg = null;
    try { pkg = contents['package.json'] ? JSON.parse(contents['package.json']) : null; } catch { pkg = null; }
    const deps = pkg ? Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }) : [];
    const front = FRONTEND_DEPS.find(d => deps.includes(d));
    const back = BACKEND_DEPS.find(d => deps.includes(d));
    const py = `${contents['requirements.txt'] || ''}\n${contents['pyproject.toml'] || ''}`;
    const pyBack = (py.match(/\b(fastapi|flask|django)\b/i) || [])[1]?.toLowerCase();
    const exposes = /^\s*EXPOSE\s+\d+/im.test(contents['Dockerfile'] || '');
    const markers = ROOT_DIR_MARKERS.filter(n => files.has(n));

    let kind = 'unknown';
    if (front) kind = 'frontend';
    else if (back || pyBack || exposes) kind = 'backend';
    else if (markers.length === 1 && markers[0] === 'index.html') kind = 'static';

    const hint = markers.map(n => {
        if (n === 'package.json' && (front || back)) return `package.json (${front || back})`;
        if ((n === 'requirements.txt' || n === 'pyproject.toml') && pyBack) return `${n} (${pyBack})`;
        return n;
    }).join(', ');
    return { kind, hint, workspaces: !!pkg?.workspaces };
}

app.post('/deploy/inspect', requireAuth, inspectLimiter, async (req, res) => {
    const empty = () => res.json({ candidates: [] });
    const { repo, branch } = req.body || {};
    const m = String(repo || '').trim().match(/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/);
    if (!m || !branch || typeof branch !== 'string' || branch.length > 255) return empty();
    const [, owner, name] = m;
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    const token = getUserToken(req.user.id);

    try {
        const tree = await githubJson(`${base}/git/trees/${encodeURIComponent(branch)}?recursive=1`, token);
        if (!Array.isArray(tree.tree) || tree.truncated) return empty();

        // Carpetas hasta profundidad 2 ('.', 'x', 'x/y') con alguno de los archivos que marcan una app
        const dirs = new Map();
        let composeEntry = null;
        for (const e of tree.tree) {
            if (e.type !== 'blob') continue;
            const parts = e.path.split('/');
            const file = parts.pop();
            if (parts.length > 2 || parts.some(p => INSPECT_IGNORED.has(p))) continue;
            if (parts.length === 0 && COMPOSE_NAMES.includes(file) && !composeEntry) composeEntry = e;
            if (!INSPECT_MARKERS.has(file)) continue;
            const dir = parts.length ? parts.join('/') : '.';
            if (!dirs.has(dir)) dirs.set(dir, new Map());
            dirs.get(dir).set(file, e);
        }

        // Una subcarpeta de otra app (frontend/public/index.html, backend/src/...) es parte de ella
        const isApp = (dir) => dirs.has(dir) && ['package.json', 'Dockerfile', 'requirements.txt', 'pyproject.toml', 'pubspec.yaml', 'pom.xml'].some(f => dirs.get(dir).has(f));
        for (const dir of [...dirs.keys()]) {
            if (dir === '.') continue;
            const parts = dir.split('/');
            const parents = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
            const parentIsApp = parents.some(isApp) || (isApp('.') && dirs.get(dir).size === 1 && dirs.get(dir).has('index.html'));
            if (parentIsApp) dirs.delete(dir);
        }

        // Contenido de los archivos que deciden el tipo (pocos y pequeños)
        const wanted = [];
        for (const [dir, files] of dirs) {
            for (const f of ['package.json', 'requirements.txt', 'pyproject.toml', 'Dockerfile']) {
                const e = files.get(f);
                if (e && (e.size || 0) <= 200 * 1024) wanted.push({ dir, f, sha: e.sha });
            }
        }
        if (composeEntry && (composeEntry.size || 0) <= 200 * 1024) wanted.unshift({ dir: '.', f: 'compose', sha: composeEntry.sha });
        const contents = {};
        await Promise.all(wanted.slice(0, INSPECT_MAX_BLOBS).map(async ({ dir, f, sha }) => {
            try {
                const blob = await githubJson(`${base}/git/blobs/${sha}`, token);
                const text = blob.encoding === 'base64' ? Buffer.from(blob.content, 'base64').toString('utf8') : String(blob.content || '');
                (contents[dir] ||= {})[f] = text;
            } catch { /* sin contenido: el tipo queda en 'unknown' */ }
        }));

        const candidates = [];
        let rootWorkspaces = false;
        for (const [dir, files] of dirs) {
            const info = classifyInspectDir(files, contents[dir] || {});
            if (dir === '.' && info.workspaces) { rootWorkspaces = true; continue; } // raíz de monorepo, no una app
            candidates.push({ path: dir, kind: info.kind, hint: info.hint });
        }

        // La raíz sin app propia pero con varias apps dentro: '.' = detección automática (frontend + backend juntos)
        if (!candidates.some(c => c.path === '.')) {
            const topLevel = candidates.filter(c => !c.path.includes('/'));
            const compose = contents['.']?.compose ? loadCompose(contents['.'].compose) : null;
            const composeApps = compose?.ok ? findAppServices(compose.doc).map(s => s.name) : [];
            if (composeApps.length || topLevel.length >= 2 || (rootWorkspaces && topLevel.length)) {
                const parts = composeApps.length ? composeApps : topLevel.map(c => c.path);
                candidates.push({ path: '.', kind: 'monorepo', hint: `${parts.join(' + ')} en un solo subdominio` });
            }
        }

        // Rutas que probablemente deben persistir: VOLUME del Dockerfile y volumes: del servicio en el compose
        const composeDoc = contents['.']?.compose ? loadCompose(contents['.'].compose) : null;
        const composeAppSvcs = composeDoc?.ok ? findAppServices(composeDoc.doc) : [];
        const contextOf = (svc) => {
            const b = svc.config.build;
            const ctx = String(typeof b === 'string' ? b : (b?.context || '.')).replace(/^\.\/+/, '').replace(/\/+$/, '');
            return ctx === '' ? '.' : ctx;
        };
        for (const c of candidates) {
            const items = dockerfileVolumePaths(contents[c.path]?.Dockerfile).map(p => ({ path: p, source: 'Dockerfile' }));
            for (const svc of composeAppSvcs) {
                if (c.kind === 'monorepo' || contextOf(svc) === c.path) {
                    items.push(...composeServiceVolumePaths(svc.config).map(p => ({ path: p, source: 'docker-compose.yml' })));
                }
            }
            c.volumes = cleanSuggestions(items).slice(0, MAX_MOUNTS);
        }

        candidates.sort((a, b) => (a.path === '.' ? -1 : b.path === '.' ? 1 : a.path.localeCompare(b.path)));
        res.set('Cache-Control', 'no-store');
        res.json({ candidates });
    } catch (e) {
        console.warn(`[Inspect] ${owner}/${name}#${branch}: ${e.message}`);
        empty();
    }
});

// 1c. Listar los repositorios personales del usuario autenticado (para el panel
// de repos en el Dashboard). Usa el token de GitHub guardado si existe para
// incluir repos privados; si no, cae a la API pública con el username del
// login de GitHub (solo disponible si el usuario inició sesión con GitHub).
app.get('/github-repos', requireAuth, async (req, res) => {
    const userId = req.user.id;
    const userLogin = req.user.username;
    const githubToken = getUserToken(userId);

    if (!githubToken && !userLogin) {
        return res.json({ repos: [], hasToken: false });
    }

    try {
        let repos = [];
        const headers = {
            'User-Agent': 'StarDest',
            Accept: 'application/vnd.github.v3+json',
            ...(githubToken ? { Authorization: `token ${githubToken}` } : {})
        };

        // Paginar para obtener todos los repos (GitHub devuelve máx 100 por página)
        let page = 1;
        while (true) {
            const url = githubToken
                ? `https://api.github.com/user/repos?per_page=100&page=${page}&affiliation=owner&sort=pushed`
                : `https://api.github.com/users/${encodeURIComponent(userLogin)}/repos?per_page=100&page=${page}&sort=pushed`;

            const ghRes = await fetch(url, { headers });
            if (!ghRes.ok) break;

            const batch = await ghRes.json();
            if (!Array.isArray(batch) || batch.length === 0) break;

            // Filtrar solo repos del propio usuario (no de organizaciones)
            repos = repos.concat(batch.filter(r => r.owner.type === 'User'));

            if (batch.length < 100) break; // última página
            page++;
        }

        const formatted = repos.map(r => ({
            id:            r.id,
            name:          r.name,
            fullName:      r.full_name,
            url:           r.html_url,
            description:   r.description || '',
            private:       r.private,
            language:      r.language || null,
            pushedAt:      r.pushed_at,
            defaultBranch: r.default_branch,
            stars:         r.stargazers_count,
        }));

        res.json({ repos: formatted, hasToken: !!githubToken });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// 1d. Listar las organizaciones del usuario autenticado. Con token guardado
// incluye organizaciones privadas; sin token, solo las públicas (requiere
// que el usuario haya iniciado sesión con GitHub para conocer su username).
app.get('/github-orgs', requireAuth, async (req, res) => {
    const userId = req.user.id;
    const userLogin = req.user.username;
    const githubToken = getUserToken(userId);

    if (!githubToken && !userLogin) {
        return res.json({ orgs: [], hasToken: false });
    }

    const headers = {
        'User-Agent': 'StarDest',
        Accept: 'application/vnd.github.v3+json',
        ...(githubToken ? { Authorization: `token ${githubToken}` } : {})
    };

    try {
        // Con token: /user/orgs devuelve todas (públicas + privadas)
        // Sin token: /users/:login/orgs devuelve solo públicas
        const url = githubToken
            ? 'https://api.github.com/user/orgs?per_page=100'
            : `https://api.github.com/users/${encodeURIComponent(userLogin)}/orgs?per_page=100`;

        const orgsRes = await fetch(url, { headers });
        if (!orgsRes.ok) return res.status(orgsRes.status).json({ error: `GitHub API error: ${orgsRes.status}` });

        const orgs = await orgsRes.json();

        // Para cada org, obtener info detallada (avatar, descripción, etc.)
        const detailed = await Promise.all(orgs.map(async org => {
            try {
                const orgRes = await fetch(`https://api.github.com/orgs/${encodeURIComponent(org.login)}`, { headers });
                if (!orgRes.ok) {
                    return { login: org.login, name: org.login, avatarUrl: org.avatar_url, description: '', publicRepos: 0, url: `https://github.com/${org.login}` };
                }
                const orgData = await orgRes.json();
                return {
                    login:       orgData.login,
                    name:        orgData.name || orgData.login,
                    avatarUrl:   orgData.avatar_url,
                    description: orgData.description || '',
                    publicRepos: orgData.public_repos || 0,
                    url:         orgData.html_url,
                };
            } catch (e) {
                return { login: org.login, name: org.login, avatarUrl: org.avatar_url, description: '', publicRepos: 0, url: `https://github.com/${org.login}` };
            }
        }));

        res.json({ orgs: detailed, hasToken: !!githubToken });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// 1e. Listar los repos de una organización específica.
app.get('/github-org-repos', requireAuth, async (req, res) => {
    const { org } = req.query;
    if (!org || !/^[a-zA-Z0-9._-]+$/.test(org)) {
        return res.status(400).json({ error: 'Nombre de organización inválido' });
    }

    const githubToken = getUserToken(req.user.id);
    const headers = {
        'User-Agent': 'StarDest',
        Accept: 'application/vnd.github.v3+json',
        ...(githubToken ? { Authorization: `token ${githubToken}` } : {})
    };

    try {
        let repos = [];
        let page = 1;
        while (true) {
            const url = `https://api.github.com/orgs/${encodeURIComponent(org)}/repos?per_page=100&page=${page}&sort=pushed&type=all`;
            const ghRes = await fetch(url, { headers });
            if (!ghRes.ok) break;

            const batch = await ghRes.json();
            if (!Array.isArray(batch) || batch.length === 0) break;

            repos = repos.concat(batch);
            if (batch.length < 100) break;
            page++;
        }

        const formatted = repos.map(r => ({
            id:            r.id,
            name:          r.name,
            fullName:      r.full_name,
            url:           r.html_url,
            description:   r.description || '',
            private:       r.private,
            language:      r.language || null,
            pushedAt:      r.pushed_at,
            defaultBranch: r.default_branch,
            stars:         r.stargazers_count,
        }));

        res.json({ repos: formatted });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ==========================================
// --- WEBHOOK DE GITHUB (push → redeploy, firmado) ---
// ==========================================
// Un secreto HMAC por deploy, guardado en un archivo persistente (no en labels de
// Docker: no aparece en `docker inspect` y se puede generar para deploys existentes).
// (misma base que DEPLOYS_DIR, que se declara más abajo en el archivo)
const WEBHOOKS_DIR = path.join(process.env.DEPLOYS_DIR || path.join(__dirname, '..', '..'), 'webhooks');
const WEBHOOK_SECRETS_FILE = path.join(WEBHOOKS_DIR, 'secrets.json');

function readWebhookSecrets() {
    try {
        return JSON.parse(fs.readFileSync(WEBHOOK_SECRETS_FILE, 'utf8'));
    } catch {
        return {};
    }
}

function writeWebhookSecrets(data) {
    fs.mkdirSync(WEBHOOKS_DIR, { recursive: true });
    const tmp = `${WEBHOOK_SECRETS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, WEBHOOK_SECRETS_FILE);
}

function getOrCreateWebhookSecret(subdomain, { rotate = false } = {}) {
    const all = readWebhookSecrets();
    if (!all[subdomain] || rotate) {
        all[subdomain] = { secret: crypto.randomBytes(24).toString('hex'), createdAt: new Date().toISOString() };
        writeWebhookSecrets(all);
    }
    return all[subdomain].secret;
}

function deleteWebhookSecret(subdomain) {
    const all = readWebhookSecrets();
    if (all[subdomain]) {
        delete all[subdomain];
        writeWebhookSecrets(all);
    }
}

// Comparación en tiempo constante para no filtrar información por tiempos de respuesta
function verifyGithubSignature(rawBody, header, secret) {
    if (!rawBody || !header || !String(header).startsWith('sha256=')) return false;
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const a = Buffer.from(String(header));
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const webhookRunning = new Set();  // subdominios construyéndose por webhook
const webhookPending = new Set();  // subdominios con otro push en cola

// Un push que llega mientras se construye ese mismo deploy se encola y corre al terminar
async function runWebhookRedeploy(job) {
    const { subdomain } = job;
    if (webhookRunning.has(subdomain)) {
        webhookPending.add(subdomain);
        console.log(`[Webhook] ${subdomain} ya se está construyendo; el push queda en cola`);
        return;
    }
    webhookRunning.add(subdomain);
    try {
        if (deploysPaused) {
            console.log(`[Webhook] Deploys en pausa — se descarta el push encolado de ${subdomain}`);
            return;
        }
        recordDeployEvent('webhook', { subdomain, userId: job.userId, userEmail: job.userEmail, repoUrl: job.repoUrl, branch: job.branch });
        // Conserva el dueño del contenedor actual; las variables las lee deployApp del almacén
        await deployApp(job.repoUrl, subdomain, job.branch, job.userId, job.userEmail, job.rootDir);
        recordDeployEvent('success', { subdomain, userId: job.userId, userEmail: job.userEmail, repoUrl: job.repoUrl, source: 'webhook' });
        console.log(`[Webhook] ${subdomain} actualizado con éxito`);
    } catch (e) {
        recordDeployEvent('error', { subdomain, userId: job.userId, userEmail: job.userEmail, repoUrl: job.repoUrl, error: e.message, source: 'webhook' });
        console.error(`[Webhook] Error actualizando ${subdomain}: ${e.message}`);
    } finally {
        webhookRunning.delete(subdomain);
        if (webhookPending.delete(subdomain)) runWebhookRedeploy(job); // hubo otro push durante el build
    }
}

app.post('/webhook', async (req, res) => {
    const event = req.headers['x-github-event'];
    if (event === 'ping') return res.status(200).send('pong');
    if (event !== 'push') return res.status(200).send('Evento ignorado');

    const signature = req.headers['x-hub-signature-256'];
    if (!signature || !req.rawBody) return res.status(401).send('Firma requerida');

    // Soporta content type JSON y form-urlencoded (payload=<json>)
    let payload = req.body;
    try {
        if (typeof req.body?.payload === 'string') payload = JSON.parse(req.body.payload);
    } catch {
        return res.status(400).send('Payload inválido');
    }

    const repoUrl = payload?.repository?.html_url;
    const branch = String(payload?.ref || '').replace('refs/heads/', '');
    if (!repoUrl || !branch) return res.status(400).send('Payload incompleto');

    try {
        // Todos los deploys de este repo y rama (un mismo repo puede estar en varios subdominios)
        const containers = await docker.listContainers({ all: true });
        const candidates = new Map();
        for (const c of containers) {
            const name = c.Names[0].slice(1);
            if (!name.startsWith('container-')) continue;
            const L = c.Labels;
            if (!L['deploy.repo'] || normalizeUrl(L['deploy.repo']) !== normalizeUrl(repoUrl)) continue;
            if ((L['deploy.branch'] || 'main') !== branch) continue;
            const sub = L['deploy.subdomain'] || name.replace(/^container-/, '').replace(/-(backend|frontend)$/, '');
            if (candidates.has(sub)) continue;
            candidates.set(sub, {
                subdomain: sub,
                repoUrl: L['deploy.repo'],
                branch,
                userId: L['deploy.userId'] || 'anonymous',
                userEmail: L['deploy.userEmail'] || 'anonymous',
                rootDir: L['deploy.rootDir'] || null, // la carpeta elegida, no la raíz
            });
        }

        // La firma decide qué deploy(s) disparar: cada webhook firma con el secreto de su subdominio
        const secrets = readWebhookSecrets();
        const matched = [...candidates.values()].filter(job =>
            secrets[job.subdomain] && verifyGithubSignature(req.rawBody, signature, secrets[job.subdomain].secret));

        if (matched.length === 0) {
            console.warn(`[Webhook] Push rechazado para ${repoUrl}#${branch} (firma inválida o deploy inexistente)`);
            return res.status(401).send('Firma inválida o deploy no encontrado');
        }

        // 503 para que el push aparezca como fallido en "Recent Deliveries" de GitHub
        if (deploysPaused) {
            console.log(`[Webhook] Deploys en pausa — se ignora el push de ${matched.map(j => j.subdomain).join(', ')}`);
            return res.status(503).send('Deploys en pausa (mantenimiento)');
        }

        res.status(202).send(`Redeploy iniciado: ${matched.map(j => j.subdomain).join(', ')}`);
        for (const job of matched) runWebhookRedeploy(job);
    } catch (e) {
        console.error('[Webhook] Error:', e.message);
        if (!res.headersSent) res.status(500).send('Error interno');
    }
});

async function findOwnedDeploy(subdomain, user) {
    const containers = await docker.listContainers({ all: true });
    const names = [`/container-${subdomain}`, `/container-${subdomain}-backend`, `/container-${subdomain}-frontend`];
    return containers.find(c =>
        c.Names.some(n => names.includes(n)) && c.Labels['deploy.userId'] === String(user.id));
}

// Ver (o crear) el secreto del webhook de un deploy propio
app.get('/deploys/:subdomain/webhook', requireAuth, async (req, res) => {
    const { subdomain } = req.params;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(subdomain)) return res.status(400).json({ error: 'Subdominio inválido' });
    try {
        if (!(await findOwnedDeploy(subdomain, req.user))) return res.status(404).json({ error: 'Deploy no encontrado' });
        res.json({
            url: `${process.env.FRONTEND_URL || 'https://stardest.com'}/webhook`,
            secret: getOrCreateWebhookSecret(subdomain),
            contentType: 'application/json',
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Generar un secreto nuevo (el anterior deja de servir)
app.post('/deploys/:subdomain/webhook/rotate', requireAuth, async (req, res) => {
    const { subdomain } = req.params;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(subdomain)) return res.status(400).json({ error: 'Subdominio inválido' });
    try {
        if (!(await findOwnedDeploy(subdomain, req.user))) return res.status(404).json({ error: 'Deploy no encontrado' });
        res.json({ secret: getOrCreateWebhookSecret(subdomain, { rotate: true }) });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Variables de entorno de un deploy propio. Los cambios se aplican en el siguiente deploy.
app.get('/deploys/:subdomain/env', requireAuth, async (req, res) => {
    const { subdomain } = req.params;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(subdomain)) return res.status(400).json({ error: 'Subdominio inválido' });
    try {
        if (!(await findOwnedDeploy(subdomain, req.user))) return res.status(404).json({ error: 'Deploy no encontrado' });
        res.set('Cache-Control', 'no-store');
        res.json({ vars: getDeployEnv(subdomain) });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Acepta { vars: [{ key, value }] } o { raw: "contenido de un .env" }
app.put('/deploys/:subdomain/env', requireAuth, async (req, res) => {
    const { subdomain } = req.params;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(subdomain)) return res.status(400).json({ error: 'Subdominio inválido' });
    try {
        if (!(await findOwnedDeploy(subdomain, req.user))) return res.status(404).json({ error: 'Deploy no encontrado' });

        let vars;
        if (typeof req.body?.raw === 'string') {
            vars = parseEnv(req.body.raw).vars.map(({ key, value }) => ({ key, value }));
        } else if (Array.isArray(req.body?.vars)) {
            vars = envFromBody(req.body.vars);
        } else {
            return res.status(400).json({ error: 'Falta "vars" o "raw"' });
        }
        const problems = validateEnv(vars);
        if (problems.length) return res.status(400).json({ error: problems[0], problems });

        setDeployEnv(subdomain, req.user.id, vars);
        console.log(`[Env] ${subdomain}: variables actualizadas (${vars.map(v => v.key).join(', ') || 'ninguna'})`);
        res.json({ saved: new Set(vars.map(v => v.key)).size });   // las repetidas se guardan una vez
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Elimina todos los contenedores de un deploy (app, backend/frontend, DB y Adminer).
// No valida dueño: eso lo hace cada endpoint que la llama.
// Los volúmenes nunca se borran con el contenedor (no se pasa v): sus datos se conservan
// salvo que se pida purgeData, y entonces se borran los del dueño del deploy.
async function removeDeployContainers(subdomain, containers, { purgeData = false } = {}) {
    const list = containers || await docker.listContainers({ all: true });
    const appNames = [`/container-${subdomain}`, `/container-${subdomain}-backend`, `/container-${subdomain}-frontend`];
    const ownerId = list.find(c => c.Names.some(n => appNames.includes(n)))?.Labels?.['deploy.userId']
        || readVolumes()[subdomain]?.userId;
    const names = [
        `/container-${subdomain}`,
        `/container-${subdomain}-backend`,
        `/container-${subdomain}-frontend`,
        `/db-${subdomain}`,
        `/adminer-${subdomain}`,
    ];
    const removed = [];
    for (const n of names) {
        const c = list.find(x => x.Names.includes(n));
        if (c) {
            await docker.getContainer(c.Id).remove({ force: true });
            console.log(`Contenedor ${n} eliminado.`);
            removed.push(n.slice(1));
        }
    }
    // Si alguien crea después un deploy con el mismo subdominio, no hereda el secreto, las variables ni los dominios
    deleteWebhookSecret(subdomain);
    deleteDeployEnv(subdomain);
    const domains = readCustomDomains();
    const own = Object.keys(domains).filter(d => domains[d].subdomain === subdomain);
    if (own.length) { own.forEach(d => delete domains[d]); writeCustomDomains(domains); }
    if (purgeData && ownerId) {
        const vols = await purgeDeployVolumes(subdomain, ownerId);
        if (vols.length) console.log(`[Volumes] ${subdomain}: datos borrados (${vols.join(', ')})`);
    }
    return removed;
}

const wantsPurgeData = (req) => req.query.purgeData === 'true' || req.query.purgeData === '1';

// ── Almacenamiento persistente de un deploy (dueño o admin) ──
// Dueño: deploy.userId del contenedor de la app; sin contenedor (deploy borrado con sus datos
// conservados), el del registro. A cualquier otro se le responde 404, como en DELETE /deploy.
async function volumeAccess(req, subdomain) {
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(subdomain)) throw httpError(400, 'Subdominio inválido');
    const containers = await docker.listContainers({ all: true });
    const names = [`/container-${subdomain}`, `/container-${subdomain}-backend`, `/container-${subdomain}-frontend`];
    const appContainers = containers.filter(c => c.Names.some(n => names.includes(n)));
    const ownerId = appContainers[0]?.Labels?.['deploy.userId'] || readVolumes()[subdomain]?.userId;
    if (!ownerId || (ownerId !== String(req.user.id) && !isAdminUser(req.user))) throw httpError(404, 'No se encontró el proyecto.');
    return { ownerId, containers, appContainers };
}

async function volumeView(subdomain, { ownerId, containers, appContainers }) {
    const entry = volumeEntry(subdomain, ownerId) || { mounts: [], suggested: [] };
    const sizes = await volumeSizes();
    // Lo que tiene montado el contenedor que corre (la etiqueta lleva solo las rutas)
    const mountedLabel = appContainers.map(c => c.Labels['deploy.volumes']).find(v => v !== undefined) || '';
    const mounted = mountedLabel ? mountedLabel.split(',').filter(Boolean) : [];
    const paths = entry.mounts.map(m => ({ path: m.path, sizeBytes: sizes.get(m.volume) ?? null, active: mounted.includes(m.path) }));
    const configured = entry.mounts.map(m => m.path);
    const pending = appContainers.length > 0
        && (configured.length !== mounted.length || configured.some(p => !mounted.includes(p)));

    let database = null;
    const db = containers.find(c => c.Names.includes(`/db-${subdomain}`));
    const dbVol = dbVolumeName(ownerId, subdomain);
    if (db || sizes.has(dbVol)) {
        const fixed = !db || (db.Mounts || []).some(m => m.Name === dbVol);
        database = { fixedVolume: fixed, sizeBytes: fixed ? (sizes.get(dbVol) ?? null) : null };
    }
    const totalBytes = paths.reduce((s, p) => s + (p.sizeBytes || 0), 0) + (database?.sizeBytes || 0);
    return {
        subdomain,
        paths,
        pending,
        suggested: (entry.suggested || []).filter(s => !configured.includes(s.path)),
        database,
        totalBytes,
        max: MAX_MOUNTS,
        deployed: appContainers.length > 0,
    };
}

app.get('/deploys/:subdomain/volumes', requireAuth, async (req, res) => {
    try {
        const access = await volumeAccess(req, req.params.subdomain);
        res.json(await volumeView(req.params.subdomain, access));
    } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
    }
});

app.put('/deploys/:subdomain/volumes', requireAuth, async (req, res) => {
    try {
        const { subdomain } = req.params;
        const access = await volumeAccess(req, subdomain);
        const paths = validateMountPaths(req.body?.paths);
        setMounts(subdomain, access.ownerId, paths);   // el dueño sigue siendo el del deploy aunque edite el admin
        console.log(`[Volumes] ${subdomain}: rutas persistentes = ${paths.join(', ') || '(ninguna)'} (se aplican en el siguiente deploy)`);
        res.json(await volumeView(subdomain, access));
    } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
    }
});

// 3. Borrar Proyecto (solo el dueño)
app.delete('/deploy/:subdomain', requireAuth, async (req, res) => {
    const { subdomain } = req.params;
    if (!subdomain) return res.status(400).json({ status: 'error', message: "Falta el subdominio" });
    try {
        console.log(`Solicitud para eliminar el proyecto: ${subdomain}`);
        const containers = await docker.listContainers({ all: true });

        // El dueño se toma del label deploy.userId del contenedor de la app. Si no
        // es del usuario (o no existe), se responde igual que "no encontrado" para
        // no revelar qué subdominios existen.
        const appNames = [`/container-${subdomain}`, `/container-${subdomain}-backend`, `/container-${subdomain}-frontend`];
        const appContainer = containers.find(c => c.Names.some(n => appNames.includes(n)));
        if (!appContainer || appContainer.Labels['deploy.userId'] !== String(req.user.id)) {
            return res.status(404).json({ status: 'warning', message: `No se encontró el proyecto.` });
        }

        const removed = await removeDeployContainers(subdomain, containers, { purgeData: wantsPurgeData(req) });

        if (removed.length) {
            res.json({ status: 'success', message: `Proyecto ${subdomain} eliminado correctamente.` });
        } else {
            res.status(404).json({ status: 'warning', message: `No se encontró el proyecto.` });
        }
    } catch (error) {
        res.status(500).json({ status: 'error', details: error.message });
    }
});

// 4. Consultar Despliegues
app.get('/deploys', requireAuth, async (req, res) => {
    try {
        const filterUserId = req.user.id || null;

        const containers = await docker.listContainers({ all: true });
        const appContainers = containers
            .filter(c => c.Names.some(name => name.includes('container-')))
            .filter(c => {
                // Si hay usuario autenticado, filtrar por su ID
                if (!filterUserId) return true;
                return c.Labels['deploy.userId'] === filterUserId;
            });

        // Agrupar por subdominio (usando el label deploy.subdomain si existe, o el nombre)
        const allCustomDomains = readCustomDomains();
        const grouped = {};
        for (const c of appContainers) {
            const labels = c.Labels;
            const subdomain = labels['deploy.subdomain'] || c.Names[0].replace('/container-', '').replace(/-backend$|-frontend$/, '');

            if (!grouped[subdomain]) {
                grouped[subdomain] = {
                    subdomain,
                    status: c.State,
                    branch: labels['deploy.branch'] || 'unknown',
                    repo: labels['deploy.repo'] || 'unknown',
                    rootDir: labels['deploy.rootDir'] || '.',
                    deployedAt: labels['deploy.timestamp'] || 'unknown',
                    userId: labels['deploy.userId'] || 'unknown',
                    userEmail: labels['deploy.userEmail'] || 'unknown',
                    roles: [],
                    database: null,
                    customDomains: Object.entries(allCustomDomains)
                        .filter(([, v]) => v.subdomain === subdomain)
                        .map(([domain]) => ({ domain })),
                    // Solo cuántas: los valores se piden aparte con GET /deploys/:subdomain/env
                    envCount: getDeployEnv(subdomain).length,
                    // Rutas persistentes configuradas (solo las rutas: el tamaño se pide con GET /deploys/:subdomain/volumes)
                    volumes: getMounts(subdomain, labels['deploy.userId']).map(m => m.path),
                };
            }

            grouped[subdomain].roles.push(labels['deploy.role'] || 'app');
            // Si cualquiera de los componentes no está 'running', reflejarlo
            if (c.State !== 'running') grouped[subdomain].status = c.State;

            // Actualizar database en cada iteración, sin importar el orden de los contenedores
            if (labels['deploy.db.type'] && !grouped[subdomain].database) {
                grouped[subdomain].database = {
                    type:       labels['deploy.db.type'],
                    host:       labels['deploy.db.host'],
                    port:       labels['deploy.db.port'],
                    name:       labels['deploy.db.name'],
                    user:       labels['deploy.db.user'],
                    password:   labels['deploy.db.password'],
                    adminerUrl: labels['deploy.db.adminerUrl'] || null,
                };
            }

            // Mantener el deployedAt más reciente entre los componentes del grupo
            if (labels['deploy.timestamp'] && labels['deploy.timestamp'] > grouped[subdomain].deployedAt) {
                grouped[subdomain].deployedAt = labels['deploy.timestamp'];
            }

            // Espacio: memoria del deploy y si Docker lo mató por pasarse (solo se revisa si no está corriendo)
            if (labels['deploy.memoryMb']) {
                grouped[subdomain].memoryMb = (grouped[subdomain].memoryMb || 0) + (Number(labels['deploy.memoryMb']) || 0);
                if (c.State !== 'running' && await containerOomKilled(c.Id)) grouped[subdomain].oomKilled = true;
            }
        }

        res.json({ status: 'success', deploys: Object.values(grouped) });
    } catch (error) {
        res.status(500).json({ status: 'error', details: error.message });
    }
});

// Dominios personalizados por deploy
const domainRegex = /^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}$/;

// POST /custom-domain — vincular un dominio propio a un subdominio ya desplegado
app.post('/custom-domain', requireAuth, async (req, res) => {
    const userId = req.user.id;
    const { subdomain, domain } = req.body;
    if (!subdomain || !domain) return res.status(400).json({ ok: false, error: 'Faltan campos' });
    if (getSpace(userId)) {
        return res.status(409).json({ ok: false, error: 'Tienes un espacio: agrega tus dominios desde Mi espacio → Dominios (con verificación por DNS)' });
    }

    if (!domainRegex.test(domain)) {
        return res.status(400).json({ ok: false, error: 'Dominio inválido' });
    }

    const containers = await docker.listContainers({ all: true });
    const container = containers.find(c =>
        (c.Names.includes(`/container-${subdomain}`) ||
         c.Names.includes(`/container-${subdomain}-frontend`)) &&
        c.Labels['deploy.userId'] === userId
    );
    if (!container) {
        return res.status(404).json({ ok: false, error: 'Deploy no encontrado o no es tuyo' });
    }

    const domains = readCustomDomains();
    if (domains[domain] && domains[domain].userId !== userId) {
        return res.status(409).json({ ok: false, error: 'Ese dominio ya está en uso' });
    }
    domains[domain] = { subdomain, userId, addedAt: new Date().toISOString() };
    writeCustomDomains(domains);

    console.log(`[Domain] Registrado: ${domain} -> ${subdomain}`);

    res.json({ ok: true, domain, subdomain, cname: `${subdomain}.stardest.com` });
});

// GET /custom-domains — dominios del usuario autenticado
app.get('/custom-domains', requireAuth, (req, res) => {
    const domains = readCustomDomains();
    const userDomains = Object.entries(domains)
        .filter(([, v]) => v.userId === req.user.id)
        .map(([domain, v]) => ({ domain, subdomain: v.subdomain, addedAt: v.addedAt }));

    res.json({ domains: userDomains });
});

// DELETE /custom-domain/:domain
app.delete('/custom-domain/:domain', requireAuth, (req, res) => {
    const { domain } = req.params;
    const domains = readCustomDomains();
    if (!domains[domain] || domains[domain].userId !== req.user.id) {
        return res.status(404).json({ ok: false, error: 'Dominio no encontrado' });
    }
    delete domains[domain];
    writeCustomDomains(domains);
    res.json({ ok: true });
});

// ==========================================
// --- STATIC SITES ---
// ==========================================
const DEPLOYS_DIR = process.env.DEPLOYS_DIR || path.join(__dirname, '..', '..');
const STATIC_SITES_DIR = path.join(DEPLOYS_DIR, 'static_sites');
const NGINX_CONFIGS_DIR = path.join(DEPLOYS_DIR, 'nginx_configs');
const STATIC_PROJECTS_FILE = path.join(DEPLOYS_DIR, 'static_projects.json');
const WEBHOOK_URL = process.env.WEBHOOK_URL || 'http://host.docker.internal:9000/hooks/deploy-static';

// ==========================================
// --- VOLÚMENES PERSISTENTES POR DEPLOY ---
// ==========================================
// Volúmenes de Docker con nombre (no carpetas del host): sin problemas de permisos y sin depender
// de la ruta del host. El registro vive aparte porque el contenedor se destruye en cada deploy.
// Nunca se borra un volumen al quitar un contenedor: solo cuando alguien lo pide explícitamente.
const VOLUMES_DIR = process.env.VOLUMES_DIR || path.join(DEPLOYS_DIR, 'volumes');
const VOLUMES_FILE = path.join(VOLUMES_DIR, 'volumes.json');
const MAX_MOUNTS = 5;
const MOUNT_PATH_RE = /^\/[A-Za-z0-9._\-/]+$/;
const FORBIDDEN_MOUNT_PREFIXES = ['/proc', '/sys', '/dev', '/etc', '/boot', '/bin', '/sbin', '/lib', '/lib32', '/lib64',
    '/usr', '/run', '/var/run', '/root'];
const DB_DATA_PATHS = { postgres: '/var/lib/postgresql/data', mysql: '/var/lib/mysql' };
const VOLUME_HELPER_IMAGE = process.env.VOLUME_HELPER_IMAGE || 'busybox:1.36';
const VOLUME_BACKUP_TIMEOUT_MS = Number(process.env.VOLUME_BACKUP_TIMEOUT_MS) || 90 * 1000;
const NO_STORAGE_NOTICE = 'ℹ Este deploy no tiene almacenamiento persistente. Los archivos que tu app escriba dentro del contenedor '
    + 'se pierden en cada deploy. Configura una ruta persistente en "Almacenamiento".';

function volumeIdPart(s) {
    return String(s).toLowerCase().replace(/[^a-z0-9_.-]/g, '-');
}
function volumeName(userId, subdomain, mountPath) {
    const h = crypto.createHash('sha1').update(mountPath).digest('hex').slice(0, 8);
    return `sd-${volumeIdPart(userId)}-${subdomain}-${h}`.toLowerCase();
}
function dbVolumeName(userId, subdomain) {
    return `sd-${volumeIdPart(userId)}-${subdomain}-db`.toLowerCase();
}

function badRequest(msg) {
    return Object.assign(new Error(msg), { status: 400 });
}

// Normaliza (sin / final, sin //) y valida una ruta del contenedor
function normalizeMountPath(input) {
    if (typeof input !== 'string') throw badRequest('Ruta inválida');
    const raw = input.trim();
    if (!raw.startsWith('/')) throw badRequest(`"${raw}" no es una ruta absoluta: debe empezar por /`);
    if (raw.includes('..')) throw badRequest(`"${raw}" no puede contener ..`);
    const p = raw.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
    if (p === '/') throw badRequest('No se puede persistir la raíz del contenedor (/)');
    if (!MOUNT_PATH_RE.test(p)) throw badRequest(`"${p}" tiene caracteres no permitidos (usa letras, números, . _ - y /)`);
    if (p.includes('docker.sock')) throw badRequest(`"${p}" no está permitida`);
    const bad = FORBIDDEN_MOUNT_PREFIXES.find(pre => p === pre || p.startsWith(pre + '/'));
    if (bad) throw badRequest(`"${p}" es una ruta del sistema (${bad}) y no se puede montar`);
    return p;
}

function validateMountPaths(list) {
    if (!Array.isArray(list)) throw badRequest('paths debe ser una lista de rutas');
    if (list.length > MAX_MOUNTS) throw badRequest(`Máximo ${MAX_MOUNTS} rutas persistentes por deploy`);
    const paths = list.map(normalizeMountPath);
    for (let i = 0; i < paths.length; i++) {
        for (let j = 0; j < paths.length; j++) {
            if (i === j) continue;
            if (paths[i] === paths[j]) throw badRequest(`La ruta ${paths[i]} está repetida`);
            if (paths[i].startsWith(paths[j] + '/')) throw badRequest(`${paths[i]} está dentro de ${paths[j]}: deja solo una de las dos`);
        }
    }
    return paths;
}

// ── Registro: { <subdominio>: { userId, mounts: [{ path, volume }], suggested: [], db: { ... } } } ──
function readVolumes() {
    try { return JSON.parse(fs.readFileSync(VOLUMES_FILE, 'utf8')) || {}; } catch { return {}; }
}
function writeVolumes(data) {
    fs.mkdirSync(VOLUMES_DIR, { recursive: true });
    const tmp = `${VOLUMES_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, VOLUMES_FILE);   // escritura atómica
}
// Solo cuenta la entrada del mismo dueño: otro usuario con el mismo subdominio no hereda rutas ni datos
function volumeEntry(subdomain, userId) {
    const e = readVolumes()[subdomain];
    return e && (userId === undefined || e.userId === String(userId)) ? e : null;
}
function getMounts(subdomain, userId) {
    return volumeEntry(subdomain, userId)?.mounts || [];
}
function updateVolumeEntry(subdomain, userId, fn) {
    const all = readVolumes();
    const cur = all[subdomain];
    const entry = cur && cur.userId === String(userId) ? cur : { userId: String(userId), mounts: [] };
    fn(entry);
    entry.updatedAt = new Date().toISOString();
    all[subdomain] = entry;
    writeVolumes(all);
    return entry;
}
function setMounts(subdomain, userId, paths) {
    return updateVolumeEntry(subdomain, userId, (e) => {
        e.mounts = paths.map(p => ({ path: p, volume: volumeName(userId, subdomain, p) }));
        e.suggested = (e.suggested || []).filter(s => !paths.includes(s.path));
    });
}
function deleteMounts(subdomain) {
    const all = readVolumes();
    if (all[subdomain]) { delete all[subdomain]; writeVolumes(all); }
}
function getDbMeta(subdomain, userId) {
    const db = volumeEntry(subdomain, userId)?.db;
    if (!db) return null;
    try { return { ...db, password: envDecrypt(db.password) }; } catch { return null; }
}
function setDbMeta(subdomain, userId, meta) {
    updateVolumeEntry(subdomain, userId, (e) => {
        e.db = { type: meta.type, name: meta.name, user: meta.user, password: envEncrypt(meta.password), volume: meta.volume };
    });
}

// ── Docker ──
async function ensureVolume(name, labels) {
    try {
        await docker.getVolume(name).inspect();
        return { created: false };
    } catch (e) {
        if (e.statusCode && e.statusCode !== 404) throw e;
    }
    await docker.createVolume({ Name: name, Labels: labels });
    forgetVolumeSizes();
    return { created: true };
}
function volumeLabels(userId, subdomain, mountPath, kind = 'app') {
    return {
        'stardest.volume': 'true',
        'stardest.kind': kind,
        'deploy.userId': String(userId),
        'deploy.subdomain': subdomain,
        'stardest.mountPath': mountPath,
    };
}

// Montajes del contenedor de la app: se leen siempre del registro (deploy, Redeploy y webhook)
async function deployMounts(subdomain, userId) {
    const mounts = getMounts(subdomain, userId);
    if (!mounts.length) {
        deployLog(subdomain, 'info', NO_STORAGE_NOTICE);
        return { Mounts: [], labels: {} };
    }
    for (const m of mounts) await ensureVolume(m.volume, volumeLabels(userId, subdomain, m.path));
    deployLog(subdomain, 'info', `Almacenamiento persistente: ${mounts.map(m => m.path).join(', ')}`);
    return {
        Mounts: mounts.map(m => ({ Type: 'volume', Source: m.volume, Target: m.path })),
        labels: { 'deploy.volumes': mounts.map(m => m.path).join(',') },   // solo las rutas
    };
}

// ── Sugerencias: VOLUME del Dockerfile y volumes: del servicio en el compose ──
function dockerfileVolumePaths(text) {
    const out = [];
    for (const line of String(text || '').split('\n')) {
        const m = line.match(/^\s*VOLUME\s+(.+)$/i);
        if (!m) continue;
        const arg = m[1].trim();
        if (arg.startsWith('[')) {
            try { out.push(...JSON.parse(arg).map(String)); } catch { /* VOLUME mal escrito */ }
        } else {
            out.push(...arg.split(/\s+/));
        }
    }
    return out;
}
function composeServiceVolumePaths(serviceConfig) {
    const out = [];
    for (const v of serviceConfig?.volumes || []) {
        if (typeof v === 'string') {
            const parts = v.split(':');
            out.push(parts.length === 1 ? parts[0] : parts[1]);   // "fuente:destino[:modo]" o solo "destino"
        } else if (v && typeof v === 'object' && typeof v.target === 'string') {
            out.push(v.target);
        }
    }
    return out;
}
// Lista sin repetidas y solo con rutas que pasarían la validación
function cleanSuggestions(items) {
    const seen = new Map();
    for (const { path: p, source } of items) {
        try {
            const n = normalizeMountPath(p);
            if (!seen.has(n)) seen.set(n, { path: n, source });
        } catch { /* ruta del sistema, relativa o docker.sock: no se sugiere */ }
    }
    return [...seen.values()];
}
function suggestMountPaths({ dockerfilePath, serviceConfig }) {
    const items = [];
    if (dockerfilePath && fs.existsSync(dockerfilePath)) {
        for (const p of dockerfileVolumePaths(fs.readFileSync(dockerfilePath, 'utf8'))) items.push({ path: p, source: 'Dockerfile' });
    }
    for (const p of composeServiceVolumePaths(serviceConfig)) items.push({ path: p, source: 'docker-compose.yml' });
    return cleanSuggestions(items);
}
// Se guardan para la interfaz y se avisan en el log; nunca se activan solas
function recordSuggestions(subdomain, userId, suggestions) {
    const active = new Set(getMounts(subdomain, userId).map(m => m.path));
    const pending = suggestions.filter(s => !active.has(s.path));
    const prev = volumeEntry(subdomain, userId);
    if (!pending.length && !prev?.suggested?.length) return;
    updateVolumeEntry(subdomain, userId, (e) => { e.suggested = pending; });
    if (pending.length) {
        deployLog(subdomain, 'info', `ℹ Rutas que parecen necesitar persistencia: ${pending.map(s => `${s.path} (${s.source})`).join(', ')}. `
            + 'Actívalas en "Almacenamiento".');
    }
}

// ── Tamaño: docker system df (una llamada para todos), cacheado 60 s ──
let volumeSizeCache = { at: 0, sizes: null };
function forgetVolumeSizes() { volumeSizeCache = { at: 0, sizes: null }; }
async function volumeSizes() {
    if (volumeSizeCache.sizes && Date.now() - volumeSizeCache.at < 60 * 1000) return volumeSizeCache.sizes;
    const sizes = new Map();
    try {
        const df = await docker.df();
        for (const v of df.Volumes || []) {
            const s = v.UsageData?.Size;
            sizes.set(v.Name, typeof s === 'number' && s >= 0 ? s : null);
        }
    } catch (e) {
        console.warn(`[Volumes] docker df: ${e.message}`);
    }
    volumeSizeCache = { at: Date.now(), sizes };
    return sizes;
}
async function listStardestVolumes() {
    const r = await docker.listVolumes();
    return (r.Volumes || []).filter(v => v.Labels && v.Labels['stardest.volume'] === 'true');
}
// Disco de un usuario en volúmenes (sus rutas persistentes y sus bases automáticas)
async function userVolumesBytes(userId) {
    const [vols, sizes] = await Promise.all([listStardestVolumes().catch(() => []), volumeSizes()]);
    return vols.filter(v => v.Labels['deploy.userId'] === String(userId))
        .reduce((s, v) => s + (sizes.get(v.Name) || 0), 0);
}

// Borra los volúmenes de un deploy (rutas persistentes y su base). Solo con petición explícita.
async function purgeDeployVolumes(subdomain, ownerId) {
    const names = new Set(getMounts(subdomain, ownerId).map(m => m.volume));
    for (const v of await listStardestVolumes().catch(() => [])) {
        if (v.Labels['deploy.subdomain'] === subdomain && v.Labels['deploy.userId'] === String(ownerId)) names.add(v.Name);
    }
    const removed = [];
    for (const n of names) {
        try { await docker.getVolume(n).remove(); removed.push(n); }
        catch (e) { if (e.statusCode !== 404) console.warn(`[Volumes] no se pudo borrar ${n}: ${e.message}`); }
    }
    deleteMounts(subdomain);
    forgetVolumeSizes();
    return removed;
}

// Imagen auxiliar para respaldos: se descarga la primera vez
async function ensureHelperImage() {
    try { await docker.getImage(VOLUME_HELPER_IMAGE).inspect(); return; } catch { /* hay que descargarla */ }
    await new Promise((resolve, reject) => {
        docker.pull(VOLUME_HELPER_IMAGE, (err, stream) => {
            if (err) return reject(err);
            docker.modem.followProgress(stream, (e) => (e ? reject(e) : resolve()));
        });
    });
}

// root_dir: carpeta del repo donde corre build_cmd y dentro de la cual se resuelve output_dir.
// Los registros anteriores no lo tienen: "." (la raíz, como hasta ahora).
function readStaticProjects() {
    if (!fs.existsSync(STATIC_PROJECTS_FILE)) return {};
    try {
        const projects = JSON.parse(fs.readFileSync(STATIC_PROJECTS_FILE, 'utf8'));
        for (const p of Object.values(projects)) if (p && typeof p === 'object' && !p.root_dir) p.root_dir = '.';
        return projects;
    }
    catch (e) { return {}; }
}

function writeStaticProjects(data) {
    fs.writeFileSync(STATIC_PROJECTS_FILE, JSON.stringify(data, null, 2));
}

// Recarga nginx usando dockerode (no requiere binario docker en el contenedor)
async function reloadNginx() {
    try {
        const container = docker.getContainer('static_server');
        const execInstance = await container.exec({
            Cmd: ['nginx', '-s', 'reload'],
            AttachStdout: true,
            AttachStderr: true,
        });
        await execInstance.start();
        console.log('[Nginx] Recargado OK');
    } catch (err) {
        console.warn('[Nginx] No se pudo recargar:', err.message);
    }
}

// 5a. GET /api/static-projects
app.get('/api/static-projects', (req, res) => {
    const projects = readStaticProjects();
    res.json({ status: 'success', projects });
});

// 5b. POST /api/static-projects
app.post('/api/static-projects', async (req, res) => {
    const { site, repo, branch = 'main', build_cmd = '', output_dir = 'dist' } = req.body;
    if (!site || !repo) {
        return res.status(400).json({ status: 'error', message: 'Faltan campos: site y repo son obligatorios' });
    }
    const siteRegex = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
    if (!siteRegex.test(site) || site.length > 40) {
        return res.status(400).json({ status: 'error', message: 'Nombre de sitio inválido' });
    }
    let root_dir;
    try { root_dir = normalizeRootDir(req.body.root_dir); }
    catch (e) { return res.status(400).json({ status: 'error', message: e.message }); }
    const projects = readStaticProjects();
    projects[site] = { repo, branch, root_dir, build_cmd, output_dir };
    writeStaticProjects(projects);
    console.log(`[Static] Proyecto registrado: ${site} → ${repo}`);

    try {
        const http = require('http');
        const body = JSON.stringify({ site });
        const url = new URL(WEBHOOK_URL);
        await new Promise((resolve, reject) => {
            const reqHook = http.request({
                hostname: url.hostname,
                port: url.port || 9000,
                path: url.pathname,
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
            }, (r) => { r.resume(); resolve(r.statusCode); });
            reqHook.on('error', reject);
            reqHook.write(body);
            reqHook.end();
        });
        console.log(`[Static] Webhook disparado para: ${site}`);
    } catch (err) {
        console.warn(`[Static] Webhook no disponible: ${err.message}`);
    }

    res.json({
        status: 'success',
        message: `Sitio '${site}' registrado y deploy iniciado`,
        url: `https://${site}.stardest.com`,
        deployedAt: new Date().toISOString(),
    });
});

// 5c. DELETE /api/static-projects/:site
app.delete('/api/static-projects/:site', async (req, res) => {
    const { site } = req.params;
    const projects = readStaticProjects();
    if (!projects[site]) {
        return res.status(404).json({ status: 'error', message: `Sitio '${site}' no encontrado` });
    }
    delete projects[site];
    writeStaticProjects(projects);

    const siteDir = path.join(STATIC_SITES_DIR, site);
    const confFile = path.join(NGINX_CONFIGS_DIR, `${site}.conf`);
    if (fs.existsSync(siteDir)) fs.rmSync(siteDir, { recursive: true, force: true });
    if (fs.existsSync(confFile)) fs.rmSync(confFile);

    await reloadNginx();
    console.log(`[Static] Proyecto eliminado: ${site}`);
    res.json({ status: 'success', message: `Sitio '${site}' eliminado` });
});

// 5d. POST /deploy/upload — Subida de .zip (drag & drop)
app.post('/deploy/upload', upload.single('file'), async (req, res) => {
    const { subdomain } = req.body;

    if (!subdomain) {
        return res.status(400).json({ status: 'error', message: 'Falta el subdominio' });
    }
    if (!req.file) {
        return res.status(400).json({ status: 'error', message: 'No se recibió ningún archivo .zip' });
    }
    const subdomainRegex = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
    if (!subdomainRegex.test(subdomain) || subdomain.length > 40) {
        return res.status(400).json({ status: 'error', message: 'Subdominio inválido' });
    }

    // Validación de magic bytes — debe ser lo primero
    if (!isValidZip(req.file.buffer)) {
        return res.status(400).json({ status: 'error', message: 'Archivo inválido. Solo se aceptan ZIPs reales.' });
    }

    try {
        if (!fs.existsSync(STATIC_SITES_DIR)) fs.mkdirSync(STATIC_SITES_DIR, { recursive: true });
        if (!fs.existsSync(NGINX_CONFIGS_DIR)) fs.mkdirSync(NGINX_CONFIGS_DIR, { recursive: true });

        const siteDir = path.join(STATIC_SITES_DIR, subdomain);
        if (fs.existsSync(siteDir)) fs.rmSync(siteDir, { recursive: true, force: true });
        fs.mkdirSync(siteDir, { recursive: true });

        console.log(`[Upload] Extrayendo zip para: ${subdomain} (${req.file.size} bytes)`);
        const zip = new AdmZip(req.file.buffer);
        const zipEntries = zip.getEntries();

        const MAX_UNCOMPRESSED = 500 * 1024 * 1024; // 500 MB
        const totalUncompressed = zipEntries.reduce((acc, entry) => acc + entry.header.size, 0);

        if (totalUncompressed > MAX_UNCOMPRESSED) {
            return res.status(400).json({ status: 'error', message: 'El archivo ZIP excede el tamaño máximo permitido descomprimido.' });
        }

        zip.extractAllTo(siteDir, true);

        const entries = fs.readdirSync(siteDir);
        if (entries.length === 1) {
            const singleEntry = path.join(siteDir, entries[0]);
            if (fs.statSync(singleEntry).isDirectory()) {
                console.log(`[Upload] Carpeta raíz detectada: ${entries[0]} — aplanando estructura`);
                const subEntries = fs.readdirSync(singleEntry);
                for (const f of subEntries) {
                    fs.renameSync(path.join(singleEntry, f), path.join(siteDir, f));
                }
                fs.rmSync(singleEntry, { recursive: true, force: true });
            }
        }
        console.log(`[Upload] Archivos extraídos en: ${siteDir}`);

        const confFile = path.join(NGINX_CONFIGS_DIR, `${subdomain}.conf`);
        if (!fs.existsSync(confFile)) {
            const nginxConf = `server {
    listen 80;
    server_name ${subdomain}.stardest.com;
    root /srv/static/${subdomain};
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }

    location ~* \\.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot)$ {
        expires 1y;
        add_header Cache-Control "public, immutable";
    }
}
`;
            fs.writeFileSync(confFile, nginxConf);
            console.log(`[Upload] Config nginx generada: ${confFile}`);
        }

        const defaultConf = path.join(NGINX_CONFIGS_DIR, 'default.conf');
        if (!fs.existsSync(defaultConf)) {
            fs.writeFileSync(defaultConf, `server {\n    listen 80 default_server;\n    server_name _;\n    return 404;\n}\n`);
        }

        const projects = readStaticProjects();
        projects[subdomain] = { repo: 'zip-upload', branch: 'upload', root_dir: '.', build_cmd: '', output_dir: '' };
        writeStaticProjects(projects);

        await reloadNginx();

        console.log(`[Upload] ✓ Despliegue exitoso: ${subdomain}.stardest.com`);
        res.json({
            status: 'success',
            url: `https://${subdomain}.stardest.com`,
            message: 'Archivo desplegado exitosamente',
            deployedAt: new Date().toISOString(),
        });
    } catch (error) {
        console.error('[Upload] Error durante el despliegue:', error.message);
        res.status(500).json({ status: 'error', details: error.message });
    }
});

// ==========================================
// --- STARDEST CONSOLE (solo admin) ---
// ==========================================
const { authenticator } = require('otplib');
authenticator.options = { window: 1 }; // tolera ±30 s de desfase de reloj

const ADMIN_GITHUB_IDS = (process.env.ADMIN_GITHUB_IDS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
const ADMIN_SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || '';
const ADMIN_TOTP_SECRET = process.env.ADMIN_TOTP_SECRET || '';
const ADMIN_SESSION_TTL = 30 * 60; // segundos

// Contenedores sobre los que la Console puede ACTUAR (solo los de usuarios)
const MANAGED_CONTAINER = /^(container|db|adminer)-[a-z0-9][a-z0-9-]*$/;
// Contenedores del sistema: solo LECTURA de logs, nunca detener/eliminar.
// Cada uno se busca por nombre de contenedor o por servicio de docker compose,
// porque el compose del servidor no está en el repo y el nombre real puede variar.
const SYSTEM_SERVICES = {
    deploy_panel:  ['deploy_panel'],
    traefik:       ['traefik'],
    static_server: ['static_server'],
    cloudflared:   ['cloudflared'],
    frontend:      ['stardest_web', 'web_frontend'],
};

// ── Estado en memoria (se reinicia si el panel se reinicia) ──
let deploysPaused = false;
const deployEvents = [];      // últimos 200 eventos de deploy
const adminAudit = [];        // últimas 200 acciones del admin
const totpState = new Map();  // userId → { fails, lockedUntil, lastCode, lastCodeAt }

function pushCapped(list, item, max = 200) {
    list.unshift(item);
    if (list.length > max) list.length = max;
}

function recordDeployEvent(type, data) {
    pushCapped(deployEvents, { ts: Date.now(), type, ...data });
}

function audit(req, action, target = '') {
    const ip = getIP(req);
    pushCapped(adminAudit, { ts: Date.now(), action, target, ip });
    logger.info({ event: 'admin_action', action, target, ip }, `[Admin] ${action} ${target}`);
}

// La sesión de StarDest viaja en la cookie httpOnly auth_token (igual que requireAuth)
function getRequestUser(req) {
    const token = req.cookies?.auth_token;
    if (!token) return null;
    try {
        return jwt.verify(token, process.env.JWT_SECRET || process.env.SESSION_SECRET || 'dev-secret');
    } catch {
        return null;
    }
}

// Se identifica por el ID numérico de GitHub (inmutable), no por el username,
// y solo si entró con GitHub: la misma persona logueada con Google no es admin.
function isAdminUser(user) {
    return !!user
        && user.provider === 'github'
        && ADMIN_GITHUB_IDS.includes(String(user.id));
}

// ── Middlewares ──
// Para cualquiera que no sea admin, /admin/* responde 404 (no revela que existe)
function requireAdmin(req, res, next) {
    const user = getRequestUser(req);
    if (!isAdminUser(user)) return res.status(404).json({ error: 'Not found' });
    req.adminUser = user;
    next();
}

function requireAdminSession(req, res, next) {
    if (!ADMIN_SESSION_SECRET) return res.status(503).json({ error: 'Console no configurada' });
    const token = req.headers['x-admin-token'];
    if (!token) return res.status(401).json({ error: 'Código TOTP requerido', code: 'TOTP_REQUIRED' });
    try {
        const payload = jwt.verify(token, ADMIN_SESSION_SECRET);
        if (payload.scope !== 'admin' || String(payload.sub) !== String(req.adminUser.id)) throw new Error('scope');
        next();
    } catch {
        return res.status(401).json({ error: 'Sesión de consola expirada', code: 'TOTP_REQUIRED' });
    }
}

const adminOnly = [requireAdmin, requireAdminSession];

// ── Helpers de monitoreo ──
function readMeminfo() {
    const txt = fs.readFileSync('/proc/meminfo', 'utf8');
    const get = (key) => Number((txt.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm')) || [])[1] || 0) * 1024;
    return {
        total: get('MemTotal'), available: get('MemAvailable'),
        swapTotal: get('SwapTotal'), swapFree: get('SwapFree'),
    };
}

async function sampleCpuPercent(ms = 400) {
    const a = os.cpus();
    await new Promise(r => setTimeout(r, ms));
    const b = os.cpus();
    let idle = 0, total = 0;
    b.forEach((cpu, i) => {
        const d = (k) => cpu.times[k] - a[i].times[k];
        const t = d('user') + d('nice') + d('sys') + d('idle') + d('irq');
        total += t;
        idle += d('idle');
    });
    return total ? Math.round((1 - idle / total) * 1000) / 10 : 0;
}

function withTimeout(promise, ms) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
    ]);
}

// Los logs de Docker sin TTY vienen multiplexados (cabecera de 8 bytes por bloque)
function demuxDockerLogs(buf) {
    if (!Buffer.isBuffer(buf)) return String(buf || '');
    const multiplexed = buf.length >= 8 && [0, 1, 2].includes(buf[0]) && buf[1] === 0 && buf[2] === 0 && buf[3] === 0;
    if (!multiplexed) return buf.toString('utf8');
    let out = '';
    let i = 0;
    while (i + 8 <= buf.length) {
        const size = buf.readUInt32BE(i + 4);
        out += buf.subarray(i + 8, i + 8 + size).toString('utf8');
        i += 8 + size;
    }
    return out;
}

async function checkHttp(url, isOk = (r) => r.ok) {
    try {
        const r = await fetch(url, { signal: AbortSignal.timeout(2500) });
        return isOk(r) ? 'ok' : 'down';
    } catch (e) {
        const code = String(e.cause?.code || e.message);
        return /ENOTFOUND|EAI_AGAIN/.test(code) ? 'unknown' : 'down';
    }
}

function findSystemContainer(containers, key) {
    const aliases = SYSTEM_SERVICES[key] || [];
    return containers.find(c =>
        c.Names.some(n => aliases.includes(n.slice(1))) ||
        aliases.includes(c.Labels?.['com.docker.compose.service']));
}

// ── TOTP ──
app.post('/admin/totp/verify', requireAdmin, (req, res) => {
    if (!ADMIN_TOTP_SECRET || !ADMIN_SESSION_SECRET) {
        return res.status(503).json({ error: 'La consola no está configurada en el servidor' });
    }
    const id = String(req.adminUser.id);
    const now = Date.now();
    const state = totpState.get(id) || { fails: 0, lockedUntil: 0, lastCode: null, lastCodeAt: 0 };

    if (state.lockedUntil > now) {
        const min = Math.ceil((state.lockedUntil - now) / 60000);
        return res.status(429).json({ error: `Demasiados intentos. Espera ${min} min.` });
    }

    const code = String(req.body?.code || '').replace(/\s/g, '');
    if (code && code === state.lastCode && now - state.lastCodeAt < 90000) {
        return res.status(401).json({ error: 'Ese código ya se usó. Espera el siguiente.' });
    }

    let valid = false;
    try {
        valid = /^\d{6}$/.test(code) && authenticator.verify({ token: code, secret: ADMIN_TOTP_SECRET });
    } catch {
        valid = false;
    }

    if (!valid) {
        state.fails += 1;
        if (state.fails >= 5) {
            state.fails = 0;
            state.lockedUntil = now + 15 * 60 * 1000;
        }
        totpState.set(id, state);
        audit(req, 'totp_fail');
        return res.status(401).json({ error: 'Código incorrecto' });
    }

    totpState.set(id, { fails: 0, lockedUntil: 0, lastCode: code, lastCodeAt: now });
    audit(req, 'totp_ok');
    const adminToken = jwt.sign({ sub: id, scope: 'admin' }, ADMIN_SESSION_SECRET, { expiresIn: ADMIN_SESSION_TTL });
    res.json({ adminToken, expiresIn: ADMIN_SESSION_TTL });
});

// ── Monitoreo: servidor + plataforma ──
app.get('/admin/overview', ...adminOnly, async (req, res) => {
    try {
        const [cpu, info, containers, disk] = await Promise.all([
            sampleCpuPercent(),
            docker.info(),
            docker.listContainers({ all: true }),
            fs.promises.statfs(DEPLOYS_DIR).catch(() => null),
        ]);

        const appContainers = containers.filter(c => c.Names.some(n => n.startsWith('/container-')));
        const subdomains = new Set(appContainers.map(c =>
            c.Labels['deploy.subdomain'] || c.Names[0].replace('/container-', '').replace(/-(backend|frontend)$/, '')));
        const users = new Set(appContainers
            .map(c => c.Labels['deploy.userId'])
            .filter(u => u && u !== 'anonymous' && u !== 'unknown'));
        const mem = readMeminfo();

        res.json({
            host: {
                cpuPercent: cpu,
                cores: os.cpus().length,
                load: os.loadavg(),
                uptime: os.uptime(),
                memory: { total: mem.total, used: mem.total - mem.available },
                swap: { total: mem.swapTotal, used: mem.swapTotal - mem.swapFree },
                disk: disk ? { total: disk.blocks * disk.bsize, used: (disk.blocks - disk.bfree) * disk.bsize } : null,
            },
            docker: {
                version: info.ServerVersion,
                containers: info.Containers,
                running: info.ContainersRunning,
                images: info.Images,
            },
            platform: {
                deploys: subdomains.size,
                containers: appContainers.length,
                running: appContainers.filter(c => c.State === 'running').length,
                restarting: appContainers.filter(c => c.State === 'restarting').map(c => c.Names[0].slice(1)),
                users: users.size,
                databases: containers.filter(c => c.Names.some(n => n.startsWith('/db-'))).length,
                paused: deploysPaused,
            },
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── Monitoreo: consumo por contenedor (más pesado, se consulta cada 30 s) ──
app.get('/admin/resources', ...adminOnly, async (req, res) => {
    try {
        const running = await docker.listContainers();
        const managed = running.filter(c => MANAGED_CONTAINER.test(c.Names[0].slice(1)));
        const results = await Promise.all(managed.map(async (c) => {
            const name = c.Names[0].slice(1);
            try {
                const s = await withTimeout(docker.getContainer(c.Id).stats({ stream: false }), 4000);
                const cache = s.memory_stats?.stats?.inactive_file ?? s.memory_stats?.stats?.cache ?? 0;
                const memory = Math.max(0, (s.memory_stats?.usage || 0) - cache);
                const cpuDelta = (s.cpu_stats?.cpu_usage?.total_usage || 0) - (s.precpu_stats?.cpu_usage?.total_usage || 0);
                const sysDelta = (s.cpu_stats?.system_cpu_usage || 0) - (s.precpu_stats?.system_cpu_usage || 0);
                const cpus = s.cpu_stats?.online_cpus || 1;
                const cpuPercent = sysDelta > 0 ? Math.round((cpuDelta / sysDelta) * cpus * 1000) / 10 : 0;
                return { name, memory, cpuPercent };
            } catch {
                return { name, memory: null, cpuPercent: null };
            }
        }));
        results.sort((a, b) => (b.memory || 0) - (a.memory || 0));
        res.json({ containers: results });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── Deploys de toda la plataforma ──
app.get('/admin/deploys', ...adminOnly, async (req, res) => {
    try {
        const containers = await docker.listContainers({ all: true });
        const grouped = {};

        for (const c of containers) {
            const name = c.Names[0].slice(1);
            if (!name.startsWith('container-')) continue;
            const L = c.Labels;
            const sub = L['deploy.subdomain'] || name.replace(/^container-/, '').replace(/-(backend|frontend)$/, '');
            const g = grouped[sub] ||= {
                subdomain: sub,
                repo: L['deploy.repo'] || 'unknown',
                branch: L['deploy.branch'] || 'unknown',
                userId: L['deploy.userId'] || 'unknown',
                userEmail: L['deploy.userEmail'] || 'unknown',
                deployedAt: L['deploy.timestamp'] || null,
                database: null,
                containers: [],
            };
            g.containers.push({ name, role: L['deploy.role'] || 'app', state: c.State, status: c.Status });
            if (!g.database && L['deploy.db.type']) g.database = { type: L['deploy.db.type'], name: L['deploy.db.name'] };
            if (L['deploy.timestamp'] && (!g.deployedAt || L['deploy.timestamp'] > g.deployedAt)) g.deployedAt = L['deploy.timestamp'];
        }

        // Bases de datos y Adminer: se agregan a su deploy, o se reportan como huérfanas
        const orphans = [];
        for (const c of containers) {
            const name = c.Names[0].slice(1);
            const m = name.match(/^(db|adminer)-(.+)$/);
            if (!m) continue;
            const entry = { name, role: m[1], state: c.State, status: c.Status };
            if (grouped[m[2]]) grouped[m[2]].containers.push(entry);
            else orphans.push({ ...entry, subdomain: m[2] });
        }

        const deploys = Object.values(grouped).map(g => ({
            ...g,
            health: g.containers.some(x => x.state === 'restarting') ? 'restarting'
                : g.containers.every(x => x.state === 'running') ? 'running' : 'degraded',
        }));
        deploys.sort((a, b) => String(b.deployedAt).localeCompare(String(a.deployedAt)));

        res.json({ deploys, orphans });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── Logs de un contenedor: de usuario (por nombre) o del sistema (por clave) ──
app.get('/admin/containers/:name/logs', ...adminOnly, async (req, res) => {
    const { name } = req.params;
    const tail = Math.min(parseInt(req.query.tail, 10) || 200, 1000);
    try {
        let target = name;
        if (!MANAGED_CONTAINER.test(name)) {
            if (!SYSTEM_SERVICES[name]) return res.status(400).json({ error: 'Contenedor no permitido' });
            const found = findSystemContainer(await docker.listContainers({ all: true }), name);
            if (!found) return res.status(404).json({ error: `No se encontró el contenedor de ${name}` });
            target = found.Id;
        }
        const buf = await docker.getContainer(target).logs({ stdout: true, stderr: true, tail, timestamps: true });
        res.json({ name, logs: demuxDockerLogs(buf) });
    } catch (e) {
        res.status(404).json({ error: e.message });
    }
});

// ── Acciones sobre contenedores de usuarios ──
app.post('/admin/containers/:name/:action', ...adminOnly, async (req, res) => {
    const { name, action } = req.params;
    if (!MANAGED_CONTAINER.test(name)) return res.status(400).json({ error: 'Contenedor no permitido' });
    if (!['restart', 'stop', 'start'].includes(action)) return res.status(400).json({ error: 'Acción no válida' });
    try {
        await docker.getContainer(name)[action]();
        audit(req, `container_${action}`, name);
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── Eliminar un deploy completo (de cualquier usuario) ──
app.delete('/admin/deploys/:subdomain', ...adminOnly, async (req, res) => {
    const { subdomain } = req.params;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(subdomain)) return res.status(400).json({ error: 'Subdominio inválido' });
    try {
        const removed = await removeDeployContainers(subdomain, undefined, { purgeData: wantsPurgeData(req) });
        audit(req, wantsPurgeData(req) ? 'deploy_delete_purge' : 'deploy_delete', subdomain);
        res.json({ ok: true, removed });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── Actividad ──
app.get('/admin/activity', ...adminOnly, (req, res) => {
    res.json({ deployEvents, audit: adminAudit });
});

// ── Salud de servicios ──
app.get('/admin/health', ...adminOnly, async (req, res) => {
    const containers = await docker.listContainers({ all: true }).catch(() => []);
    const state = (key) => {
        const c = findSystemContainer(containers, key);
        return !c ? 'missing' : c.State === 'running' ? 'ok' : 'down';
    };
    const [dockerOk, webhook] = await Promise.all([
        docker.ping().then(() => 'ok').catch(() => 'down'),
        // adnanh/webhook responde 404 a un hook inexistente: cualquier respuesta = vivo
        checkHttp('http://host.docker.internal:9000/hooks/health-check', () => true),
    ]);
    res.json({
        paused: deploysPaused,
        checks: [
            { name: 'Docker (docker.sock)', status: dockerOk },
            { name: 'Traefik', status: state('traefik') },
            { name: 'Webhook autodeploy (:9000)', status: webhook },
            { name: 'Static server', status: state('static_server') },
            { name: 'Cloudflare Tunnel', status: state('cloudflared') },
            { name: 'Frontend StarDest', status: state('frontend') },
        ],
    });
});

// ── Mantenimiento ──
app.post('/admin/maintenance', ...adminOnly, (req, res) => {
    deploysPaused = !!req.body?.paused;
    audit(req, deploysPaused ? 'deploys_paused' : 'deploys_resumed');
    res.json({ paused: deploysPaused });
});

// ── Volúmenes (Console): todos los stardest.volume=true con dueño, tamaño y si quedaron huérfanos ──
const VOLUME_NAME_RE = /^sd-[a-z0-9_.-]+$/;

async function adminVolume(name) {
    if (!VOLUME_NAME_RE.test(name)) throw httpError(400, 'Nombre de volumen inválido');
    try {
        const v = await docker.getVolume(name).inspect();
        if (v.Labels?.['stardest.volume'] !== 'true') throw httpError(404, 'No es un volumen de StarDest');
        return v;
    } catch (e) {
        if (e.status) throw e;
        if (e.statusCode === 404) throw httpError(404, 'Ese volumen no existe');
        throw e;
    }
}

app.get('/admin/volumes', ...adminOnly, async (req, res) => {
    try {
        const [vols, sizes, containers] = await Promise.all([listStardestVolumes(), volumeSizes(), docker.listContainers({ all: true })]);
        const registry = readVolumes();
        const inUse = new Set(containers.flatMap(c => (c.Mounts || []).map(m => m.Name)).filter(Boolean));
        const ownerOf = (sub) => {
            const names = [`/container-${sub}`, `/container-${sub}-backend`, `/container-${sub}-frontend`];
            return containers.find(c => c.Names.some(n => names.includes(n)))?.Labels?.['deploy.userId'] || null;
        };
        const users = (() => { try { return readJsonFile(SPACE_USERS_FILE); } catch { return {}; } })();
        const volumes = vols.map(v => {
            const L = v.Labels;
            const sub = L['deploy.subdomain'];
            const owner = L['deploy.userId'];
            const deployOwner = ownerOf(sub);
            const reg = registry[sub];
            const registered = reg?.userId === owner && (reg.mounts.some(m => m.volume === v.Name) || reg.db?.volume === v.Name);
            return {
                name: v.Name,
                kind: L['stardest.kind'] || 'app',
                subdomain: sub,
                userId: owner,
                owner: users[owner]?.login || users[owner]?.email || users[owner]?.name || null,
                mountPath: L['stardest.mountPath'] || null,
                sizeBytes: sizes.get(v.Name) ?? null,
                createdAt: v.CreatedAt || null,
                inUse: inUse.has(v.Name),
                // Huérfano: su deploy ya no existe (o ahora es de otro usuario)
                orphan: deployOwner !== owner,
                registered,
            };
        }).sort((a, b) => (a.subdomain || '').localeCompare(b.subdomain || '') || a.name.localeCompare(b.name));
        res.json({ volumes, totalBytes: volumes.reduce((s, v) => s + (v.sizeBytes || 0), 0) });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.delete('/admin/volumes/:name', ...adminOnly, async (req, res) => {
    try {
        const v = await adminVolume(req.params.name);
        if (req.query.confirm !== v.Name) throw httpError(400, 'Falta confirmar con el nombre del volumen');
        try {
            await docker.getVolume(v.Name).remove();
        } catch (e) {
            if (e.statusCode === 409) throw httpError(409, 'El volumen está en uso por un contenedor: detén o borra el deploy primero');
            throw e;
        }
        // Que el registro no siga apuntando a un volumen que ya no existe
        const sub = v.Labels['deploy.subdomain'];
        const all = readVolumes();
        const e = all[sub];
        if (e && e.userId === v.Labels['deploy.userId']) {
            e.mounts = e.mounts.filter(m => m.volume !== v.Name);
            if (e.db?.volume === v.Name) delete e.db;
            if (!e.mounts.length && !e.db && !(e.suggested || []).length) delete all[sub];
            writeVolumes(all);
        }
        forgetVolumeSizes();
        audit(req, 'volume_delete', v.Name);
        res.json({ ok: true });
    } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
    }
});

// Enlace firmado (2 min) para descargar el respaldo con un <a href>: el navegador no manda X-Admin-Token
app.post('/admin/volumes/:name/backup-link', ...adminOnly, async (req, res) => {
    try {
        const v = await adminVolume(req.params.name);
        const token = jwt.sign({ k: 'volume-backup', sub: String(req.adminUser.id), v: v.Name }, FILE_LINK_KEY, { expiresIn: '2m' });
        res.json({ url: `/api/admin/volumes/${encodeURIComponent(v.Name)}/backup?t=${encodeURIComponent(token)}` });
    } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
    }
});

// Con ?t= vale el enlace firmado (de un admin y para este volumen); sin él, la sesión de consola
function volumeBackupAuth(req, res, next) {
    if (!req.query.t) return requireAdmin(req, res, () => requireAdminSession(req, res, next));
    try {
        const p = jwt.verify(String(req.query.t), FILE_LINK_KEY);
        if (p.k !== 'volume-backup' || p.v !== req.params.name || !ADMIN_GITHUB_IDS.includes(String(p.sub))) throw new Error('scope');
        req.adminUser = { id: p.sub };
        next();
    } catch {
        res.status(404).json({ error: 'Not found' });
    }
}

// Respaldo: tar.gz del volumen, generado al vuelo (no se guarda copia en el servidor).
// Cloudflare corta a los 100 s: pasado el límite se aborta.
app.get('/admin/volumes/:name/backup', volumeBackupAuth, async (req, res) => {
    let helper = null;
    let timer = null;
    try {
        const v = await adminVolume(req.params.name);
        await ensureHelperImage();
        helper = await docker.createContainer({
            Image: VOLUME_HELPER_IMAGE,
            Cmd: ['tar', 'czf', '-', '-C', '/data', '.'],
            Labels: { 'stardest.helper': 'volume-backup' },
            HostConfig: { Mounts: [{ Type: 'volume', Source: v.Name, Target: '/data', ReadOnly: true }], NetworkMode: 'none', AutoRemove: false },
        });
        const stream = await helper.attach({ stream: true, stdout: true, stderr: true });
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        res.setHeader('Content-Type', 'application/gzip');
        res.setHeader('Content-Disposition', `attachment; filename="${v.Name}-${stamp}.tar.gz"`);
        res.setHeader('Cache-Control', 'no-store');
        const errors = [];
        const stderr = new (require('stream').Writable)({ write(chunk, _enc, cb) { errors.push(chunk.toString()); cb(); } });
        docker.modem.demuxStream(stream, res, stderr);
        timer = setTimeout(() => {
            console.warn(`[Volumes] respaldo de ${v.Name}: pasó el límite de ${VOLUME_BACKUP_TIMEOUT_MS / 1000} s`);
            helper.kill().catch(() => {});
        }, VOLUME_BACKUP_TIMEOUT_MS);
        req.on('close', () => { if (!res.writableEnded) helper?.kill().catch(() => {}); });
        await helper.start();
        const result = await helper.wait();
        clearTimeout(timer);
        if (result.StatusCode !== 0) console.warn(`[Volumes] respaldo de ${v.Name} terminó con ${result.StatusCode}: ${errors.join('').slice(0, 300)}`);
        audit(req, 'volume_backup', v.Name);
        res.end();
    } catch (e) {
        clearTimeout(timer);
        if (!res.headersSent) res.status(e.status || 500).json({ error: e.message });
        else res.destroy(e);
    } finally {
        if (helper) helper.remove({ force: true }).catch(() => {});
    }
});

app.post('/admin/prune', ...adminOnly, async (req, res) => {
    try {
        const r = await docker.pruneImages({ filters: { dangling: ['true'] } });
        audit(req, 'prune_images');
        res.json({ reclaimed: r.SpaceReclaimed || 0, deleted: (r.ImagesDeleted || []).length });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ==========================================
// --- BOARD (pizarra de arquitectura) ---
// ==========================================
const BOARDS_DIR = path.join(DEPLOYS_DIR, 'boards');
const BOARD_KINDS = ['client', 'frontend', 'backend', 'app', 'database', 'cache', 'worker', 'external', 'note'];
const MAX_BOARDS_PER_USER = 20;
const MAX_BOARD_NODES = 300;
const MAX_BOARD_EDGES = 600;

// Un archivo por usuario, elegido con el JWT (nunca con datos del cliente).
// Incluye el provider para que IDs de Google y GitHub nunca choquen.
function boardsFile(user) {
    const safe = `${user.provider || 'user'}-${String(user.id)}`.replace(/[^a-zA-Z0-9_-]/g, '');
    return path.join(BOARDS_DIR, `${safe}.json`);
}

function readUserBoards(user) {
    try {
        const boards = JSON.parse(fs.readFileSync(boardsFile(user), 'utf8'));
        return Array.isArray(boards) ? boards : [];
    } catch {
        return [];
    }
}

function writeUserBoards(user, boards) {
    fs.mkdirSync(BOARDS_DIR, { recursive: true });
    const file = boardsFile(user);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(boards));
    fs.renameSync(tmp, file); // escritura atómica: nunca queda un archivo a medias
}

const clampStr = (v, max) => String(v ?? '').slice(0, max);
const boardNum = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : 0);

// Nunca se guarda lo que manda el cliente tal cual: se normaliza y se limita
function sanitizeBoardContent({ nodes = [], edges = [], viewport = {} } = {}) {
    const cleanNodes = (Array.isArray(nodes) ? nodes : []).slice(0, MAX_BOARD_NODES).map(n => ({
        id: clampStr(n?.id, 64),
        type: 'stardest',
        position: { x: boardNum(n?.position?.x), y: boardNum(n?.position?.y) },
        data: {
            kind: BOARD_KINDS.includes(n?.data?.kind) ? n.data.kind : 'app',
            label: clampStr(n?.data?.label, 80),
            notes: clampStr(n?.data?.notes, 1000),
            deploy: /^[a-z0-9-]{0,40}$/.test(n?.data?.deploy || '') ? (n?.data?.deploy || '') : '',
        },
    })).filter(n => n.id);

    const ids = new Set(cleanNodes.map(n => n.id));
    const cleanEdges = (Array.isArray(edges) ? edges : []).slice(0, MAX_BOARD_EDGES).map(e => ({
        id: clampStr(e?.id, 140),
        source: clampStr(e?.source, 64),
        target: clampStr(e?.target, 64),
        sourceHandle: e?.sourceHandle ? clampStr(e.sourceHandle, 16) : null,
        targetHandle: e?.targetHandle ? clampStr(e.targetHandle, 16) : null,
        label: clampStr(e?.label, 60),
    })).filter(e => e.id && ids.has(e.source) && ids.has(e.target));

    return {
        nodes: cleanNodes,
        edges: cleanEdges,
        viewport: {
            x: boardNum(viewport?.x),
            y: boardNum(viewport?.y),
            zoom: Math.min(4, Math.max(0.1, boardNum(viewport?.zoom) || 1)),
        },
    };
}

// Listar pizarras del usuario
app.get('/boards', requireAuth, (req, res) => {
    const boards = readUserBoards(req.user)
        .map(({ id, name, updatedAt, nodes }) => ({ id, name, updatedAt, nodeCount: (nodes || []).length }))
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    res.json({ boards });
});

// Crear pizarra (vacía o con contenido inicial)
app.post('/boards', requireAuth, (req, res) => {
    try {
        const boards = readUserBoards(req.user);
        if (boards.length >= MAX_BOARDS_PER_USER) {
            return res.status(400).json({ error: `Máximo ${MAX_BOARDS_PER_USER} pizarras por usuario` });
        }
        const now = new Date().toISOString();
        const board = {
            id: crypto.randomUUID(),
            name: clampStr(req.body?.name || 'Nueva pizarra', 60),
            createdAt: now,
            updatedAt: now,
            ...sanitizeBoardContent(req.body),
        };
        boards.push(board);
        writeUserBoards(req.user, boards);
        res.status(201).json({ board });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Obtener una pizarra
app.get('/boards/:id', requireAuth, (req, res) => {
    const board = readUserBoards(req.user).find(b => b.id === req.params.id);
    if (!board) return res.status(404).json({ error: 'Pizarra no encontrada' });
    res.json({ board });
});

// Guardar (autoguardado desde el editor). Si el body no trae nodes/edges
// (p. ej. solo renombrar), el contenido existente no se pisa con una pizarra vacía.
app.put('/boards/:id', requireAuth, (req, res) => {
    try {
        const boards = readUserBoards(req.user);
        const i = boards.findIndex(b => b.id === req.params.id);
        if (i === -1) return res.status(404).json({ error: 'Pizarra no encontrada' });
        const hasContent = Array.isArray(req.body?.nodes) && Array.isArray(req.body?.edges);
        boards[i] = {
            ...boards[i],
            ...(hasContent ? sanitizeBoardContent(req.body) : {}),
            name: req.body?.name ? clampStr(req.body.name, 60) : boards[i].name,
            updatedAt: new Date().toISOString(),
        };
        writeUserBoards(req.user, boards);
        res.json({ updatedAt: boards[i].updatedAt });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Eliminar
app.delete('/boards/:id', requireAuth, (req, res) => {
    try {
        const boards = readUserBoards(req.user);
        const next = boards.filter(b => b.id !== req.params.id);
        if (next.length === boards.length) return res.status(404).json({ error: 'Pizarra no encontrada' });
        writeUserBoards(req.user, next);
        res.json({ ok: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ==========================================
// --- ARCHIVOS (gestor de archivos, solo admin, sin TOTP) ---
// ==========================================
const FILES_BASE = path.join(DEPLOYS_DIR, 'files');
const FILES_ROOT = path.join(FILES_BASE, 'data');   // lo que ve el usuario
const FILES_TMP  = path.join(FILES_BASE, 'tmp');    // subidas en curso (mismo disco: el rename es atómico)
const FILE_CHUNK_MAX      = 25 * 1024 * 1024;       // el cliente manda trozos de 20 MB
const FILE_MAX_BYTES      = 10 * 1024 ** 3;         // 10 GB por archivo
const FILE_MIN_FREE_BYTES = 5 * 1024 ** 3;          // el disco nunca debe quedar con menos de 5 GB libres
// Derivada del mismo secreto que firma las sesiones (JWT_SECRET o SESSION_SECRET): si solo
// se usara SESSION_SECRET y en producción solo existiera JWT_SECRET, la clave sería
// 'dev-secret' y cualquiera podría fabricar enlaces de descarga.
const FILE_LINK_KEY = crypto.createHash('sha256')
    .update('files-download:' + (process.env.JWT_SECRET || process.env.SESSION_SECRET || 'dev-secret')).digest();

// Tipos que se pueden abrir en el navegador. SVG y HTML quedan fuera a propósito: ejecutan JavaScript.
const FILE_INLINE_TYPES = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
    mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
    pdf: 'application/pdf',
    txt: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8',
    json: 'text/plain; charset=utf-8', csv: 'text/plain; charset=utf-8', xml: 'text/plain; charset=utf-8',
};

try {
    fs.mkdirSync(FILES_ROOT, { recursive: true });
    // Las subidas a medias de un arranque anterior ya no se pueden reanudar
    fs.rmSync(FILES_TMP, { recursive: true, force: true });
    fs.mkdirSync(FILES_TMP, { recursive: true });
} catch (e) {
    console.warn('[Files] No se pudo preparar la carpeta de archivos:', e.message);
}

// ── Helpers ──
function httpError(status, message) {
    const e = new Error(message);
    e.status = status;
    return e;
}

const filesHandler = (fn) => async (req, res) => {
    try {
        await fn(req, res);
    } catch (e) {
        if (res.headersSent) return;
        const status = e.status || (e.code === 'ENOSPC' ? 507 : 500);
        res.status(status).json({ error: e.code === 'ENOSPC' ? 'El disco está lleno' : e.message });
    }
};

const FILE_BAD_CHARS = /[\\\/\u0000-\u001f\u007f]/;

// Nombre de archivo o carpeta válido (sin rutas ni caracteres de control), o null
function validFileName(name) {
    if (typeof name !== 'string') return null;
    const n = name.normalize('NFC').trim();
    if (!n || n === '.' || n === '..' || FILE_BAD_CHARS.test(n) || Buffer.byteLength(n) > 255) return null;
    return n;
}

// Ruta relativa del cliente → ruta absoluta dentro de root
function filesResolve(root, rel = '') {
    if (typeof rel !== 'string') throw httpError(400, 'Ruta inválida');
    const parts = rel.split('/').filter(Boolean);
    if (parts.some(p => p === '.' || p === '..' || FILE_BAD_CHARS.test(p))) throw httpError(400, 'Ruta inválida');
    return path.join(root, ...parts);
}

// Además de revisar el texto de la ruta, comprueba la ruta real en disco: un enlace simbólico no puede sacar de root
async function filesPath(root, rel, { mustExist = true } = {}) {
    const abs = filesResolve(root, rel);
    const target = mustExist ? abs : path.dirname(abs);
    const [real, realRoot] = await Promise.all([
        fs.promises.realpath(target).catch(() => null),
        fs.promises.realpath(root),
    ]);
    if (!real) throw httpError(404, 'No existe');
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw httpError(403, 'Ruta fuera de la carpeta de archivos');
    return abs;
}

async function filesDir(root, rel) {
    const abs = await filesPath(root, rel);
    if (!(await fs.promises.stat(abs)).isDirectory()) throw httpError(400, 'No es una carpeta');
    return abs;
}

const filesExists = (p) => fs.promises.access(p).then(() => true, () => false);

// "foto.png" → "foto (1).png" si ya existe
async function uniqueFilePath(dir, name) {
    const ext = path.extname(name);
    const base = ext ? name.slice(0, -ext.length) : name;
    let candidate = name;
    for (let i = 1; i < 1000 && await filesExists(path.join(dir, candidate)); i++) {
        candidate = `${base} (${i})${ext}`;
    }
    return path.join(dir, candidate);
}

async function filesDisk(root) {
    const s = await fs.promises.statfs(root);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
}

// Bytes de una carpeta (recursivo, sin seguir enlaces). Cacheado 30 s por carpeta.
const dirBytesCache = new Map();   // ruta → { at, bytes }
async function dirBytes(dir, { fresh = false } = {}) {
    const hit = dirBytesCache.get(dir);
    if (!fresh && hit && Date.now() - hit.at < 30000) return hit.bytes;
    let total = 0;
    const walk = async (d) => {
        let entries;
        try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) await walk(p);
            else if (e.isFile()) total += (await fs.promises.stat(p).catch(() => ({ size: 0 }))).size;
        }
    };
    await walk(dir);
    dirBytesCache.set(dir, { at: Date.now(), bytes: total });
    return total;
}
const forgetDirBytes = (dir) => dirBytesCache.delete(dir);

/**
 * Gestor de archivos reutilizable: lo usan Archivos (admin) y "Mi espacio" (cada usuario con su carpeta).
 *   root(req)              → carpeta raíz de esta petición (el middleware del router ya validó el acceso)
 *   tmpDir                 → subidas en curso; debe estar en el mismo montaje que root (rename atómico)
 *   maxFileBytes(req)      → tope por archivo
 *   reserve(req, bytes)    → lanza httpError si no caben `bytes` más (cuota o disco libre)
 *   usage(req)             → cuerpo de GET /usage
 *   linkSub(req)           → identidad que va en el enlace firmado de descarga
 *   rootForLink(sub)       → raíz para un enlace firmado (null = ya no tiene acceso)
 *   downloadPath           → ruta pública de descarga (con el prefijo /api del frontend)
 *   audit(req, acción, ruta)
 *   maxUploads(req)        → subidas simultáneas por raíz
 */
function createFilesRouter(opts) {
    const router = express.Router();
    const uploads = new Map();  // uploadId → { root, tmp, dir, name, size, received, last }
    const rel = (req, abs) => path.relative(opts.root(req), abs);
    const pendingBytes = (root) => [...uploads.values()].filter(u => u.root === root).reduce((s, u) => s + u.size, 0);

    // Descarga con enlace firmado: va sin sesión (se abre en pestaña nueva o en el reproductor de video)
    const download = async (req, res) => {
        try {
            const payload = jwt.verify(String(req.query.t || ''), FILE_LINK_KEY);
            if (payload.k !== opts.kind) throw new Error('otro gestor');
            const root = await opts.rootForLink(String(payload.sub));
            if (!root) throw new Error('sin acceso');
            const abs = await filesPath(root, payload.p);
            if (!(await fs.promises.stat(abs)).isFile()) throw new Error('no es un archivo');

            const name = path.basename(abs);
            const ext = path.extname(name).slice(1).toLowerCase();
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Cache-Control', 'private, no-store');
            if (payload.i === 1 && FILE_INLINE_TYPES[ext]) {
                res.setHeader('Content-Type', FILE_INLINE_TYPES[ext]);
                res.setHeader('Content-Disposition', 'inline');
                // Defensa extra: aunque el tipo sea "seguro", la respuesta no puede ejecutar scripts
                if (ext !== 'pdf') res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
            } else {
                res.attachment(name);
            }
            // sendFile soporta peticiones Range: se puede avanzar en videos y retomar descargas
            res.sendFile(abs, { dotfiles: 'allow' }, (err) => {
                if (err && !res.headersSent) res.status(err.status || 500).end();
            });
        } catch {
            res.status(404).json({ error: 'Not found' });
        }
    };

    // Listar una carpeta
    router.get('/list', filesHandler(async (req, res) => {
        const r = String(req.query.path || '');
        const dir = await filesDir(opts.root(req), r);
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        const items = [];
        for (const e of entries.slice(0, 5000)) {
            if (e.isSymbolicLink() || (!e.isFile() && !e.isDirectory())) continue;
            const st = await fs.promises.stat(path.join(dir, e.name)).catch(() => null);
            if (!st) continue;
            items.push({
                name: e.name,
                type: e.isDirectory() ? 'dir' : 'file',
                size: e.isDirectory() ? null : st.size,
                modified: st.mtime.toISOString(),
                previewable: e.isFile() && !!FILE_INLINE_TYPES[path.extname(e.name).slice(1).toLowerCase()],
            });
        }
        res.json({ path: r, items, truncated: entries.length > 5000 });
    }));

    // Espacio usado y disponible
    router.get('/usage', filesHandler(async (req, res) => {
        res.json(await opts.usage(req));
    }));

    // Crear carpeta
    router.post('/mkdir', filesHandler(async (req, res) => {
        const name = validFileName(req.body?.name);
        if (!name) throw httpError(400, 'Nombre inválido');
        const parent = await filesDir(opts.root(req), String(req.body?.path || ''));
        const target = path.join(parent, name);
        try {
            await fs.promises.mkdir(target);
        } catch (e) {
            if (e.code === 'EEXIST') throw httpError(409, 'Ya existe un elemento con ese nombre');
            throw e;
        }
        opts.audit(req, 'files_mkdir', rel(req, target));
        res.status(201).json({ ok: true });
    }));

    // Renombrar o mover: "to" es la ruta completa de destino, incluido el nombre final
    router.post('/move', filesHandler(async (req, res) => {
        const root = opts.root(req);
        const fromRel = String(req.body?.from || '');
        const toParts = String(req.body?.to || '').split('/').filter(Boolean);
        if (!fromRel.split('/').filter(Boolean).length) throw httpError(400, 'No se puede mover la carpeta raíz');
        const newName = validFileName(toParts[toParts.length - 1]);
        if (!newName) throw httpError(400, 'Nombre inválido');

        const from = await filesPath(root, fromRel);
        const toParent = await filesDir(root, toParts.slice(0, -1).join('/'));
        const to = path.join(toParent, newName);

        if (to === from) return res.json({ ok: true });
        if (to.startsWith(from + path.sep)) throw httpError(400, 'No puedes mover una carpeta dentro de sí misma');
        if (await filesExists(to)) throw httpError(409, 'Ya existe un elemento con ese nombre');

        await fs.promises.rename(from, to);
        opts.audit(req, 'files_move', `${fromRel} -> ${rel(req, to)}`);
        res.json({ ok: true });
    }));

    // Eliminar archivos y carpetas (las carpetas con todo su contenido)
    router.post('/delete', filesHandler(async (req, res) => {
        const root = opts.root(req);
        const paths = Array.isArray(req.body?.paths) ? req.body.paths.slice(0, 500) : [];
        if (!paths.length) throw httpError(400, 'Nada que eliminar');
        let removed = 0;
        for (const r of paths.map(String)) {
            if (!r.split('/').filter(Boolean).length) continue;       // nunca la carpeta raíz
            try {
                await fs.promises.rm(await filesPath(root, r), { recursive: true });
                removed++;
                opts.audit(req, 'files_delete', r);
            } catch (e) {
                if (e.status !== 404) throw e;
            }
        }
        forgetDirBytes(root);
        res.json({ ok: true, removed });
    }));

    // Enlace firmado para abrir o descargar un archivo
    router.post('/link', filesHandler(async (req, res) => {
        const r = String(req.body?.path || '');
        const abs = await filesPath(opts.root(req), r);
        if (!(await fs.promises.stat(abs)).isFile()) throw httpError(400, 'No es un archivo');
        const ext = path.extname(abs).slice(1).toLowerCase();
        const inline = req.body?.inline === true && !!FILE_INLINE_TYPES[ext];
        const token = jwt.sign(
            { k: opts.kind, sub: String(opts.linkSub(req)), p: r, i: inline ? 1 : 0 },
            FILE_LINK_KEY,
            { expiresIn: inline ? '4h' : '2m' },
        );
        res.json({ url: `${opts.downloadPath}?t=${encodeURIComponent(token)}` });
    }));

    // Leer un archivo de texto. Se rechaza si es binario o no es UTF-8 válido: guardarlo lo corrompería.
    router.get('/content', filesHandler(async (req, res) => {
        const abs = await filesPath(opts.root(req), String(req.query.path || ''));
        const st = await fs.promises.stat(abs);
        if (!st.isFile()) throw httpError(400, 'No es un archivo');
        if (st.size > FILE_EDIT_MAX) throw httpError(413, `Solo se pueden editar archivos de hasta ${FILE_EDIT_MAX / 1024 ** 2} MB`);
        const buf = await fs.promises.readFile(abs);
        const text = buf.toString('utf8');
        if (buf.subarray(0, 8000).includes(0) || !Buffer.from(text, 'utf8').equals(buf)) {
            throw httpError(415, 'El archivo no es texto UTF-8');
        }
        res.json({ content: text, modified: String(st.mtimeMs) });
    }));

    // Guardar (o crear con ?create=1). ?expected= es el "modified" que se leyó: si el archivo cambió
    // mientras tanto responde 409 en lugar de pisar los cambios de otro. El cuerpo va como texto plano
    // porque el JSON global tiene límite de 1 MB.
    router.put('/content',
        express.text({ type: 'text/plain', limit: FILE_EDIT_MAX + 1024 }),
        filesHandler(async (req, res) => {
            const root = opts.root(req);
            const r = String(req.query.path || '');
            const create = req.query.create === '1';
            if (typeof req.body !== 'string') throw httpError(400, 'Contenido inválido');
            const newSize = Buffer.byteLength(req.body);
            if (newSize > FILE_EDIT_MAX) throw httpError(413, 'El contenido es demasiado grande');

            let abs, oldSize = 0;
            if (create) {
                const parts = r.split('/').filter(Boolean);
                const name = validFileName(parts.pop());
                if (!name) throw httpError(400, 'Nombre inválido');
                abs = path.join(await filesDir(root, parts.join('/')), name);
                if (await filesExists(abs)) throw httpError(409, 'Ya existe un elemento con ese nombre');
            } else {
                abs = await filesPath(root, r);
                const st = await fs.promises.stat(abs);
                if (!st.isFile()) throw httpError(400, 'No es un archivo');
                if (req.query.expected && String(st.mtimeMs) !== String(req.query.expected)) {
                    return res.status(409).json({ error: 'El archivo cambió desde que lo abriste', conflict: true });
                }
                oldSize = st.size;
            }
            if (newSize > oldSize) await opts.reserve(req, newSize - oldSize);

            // Escribir aparte y renombrar: si algo falla a la mitad, el archivo original queda intacto
            const tmp = path.join(opts.tmpDir, `${crypto.randomUUID()}.edit`);
            try {
                await fs.promises.writeFile(tmp, req.body, 'utf8');
                await fs.promises.rename(tmp, abs);
            } finally {
                await fs.promises.rm(tmp, { force: true });
            }
            const st = await fs.promises.stat(abs);
            forgetDirBytes(root);
            opts.audit(req, create ? 'files_create' : 'files_edit', rel(req, abs));
            res.json({ ok: true, modified: String(st.mtimeMs), size: st.size });
        }));

    // ── Subida por trozos (Cloudflare rechaza peticiones de más de 100 MB) ──
    router.post('/upload/init', filesHandler(async (req, res) => {
        const root = opts.root(req);
        const name = validFileName(req.body?.name);
        if (!name) throw httpError(400, 'Nombre de archivo inválido');
        const size = Number(req.body?.size);
        if (!Number.isSafeInteger(size) || size < 0) throw httpError(400, 'Tamaño inválido');
        const maxFile = opts.maxFileBytes(req);
        if (size > maxFile) throw httpError(413, `El límite por archivo es ${fmtMb(maxFile)}`);
        if ([...uploads.values()].filter(u => u.root === root).length >= opts.maxUploads(req)) {
            throw httpError(429, 'Demasiadas subidas en curso');
        }

        const dir = await filesDir(root, String(req.body?.path || ''));
        // Lo que ya se está subiendo también cuenta: varias subidas a la vez no pueden pasarse juntas
        await opts.reserve(req, size + pendingBytes(root));

        const id = crypto.randomUUID();
        const tmp = path.join(opts.tmpDir, `${id}.part`);
        await fs.promises.writeFile(tmp, '');
        uploads.set(id, { root, tmp, dir, name, size, received: 0, last: Date.now() });
        res.json({ uploadId: id });
    }));

    // Una subida solo la toca quien la empezó (misma raíz)
    const ownUpload = (req) => {
        const up = uploads.get(req.params.id);
        return up && up.root === opts.root(req) ? up : null;
    };

    // Un trozo. Se escribe en su posición exacta, así que reintentar un trozo es seguro.
    router.put('/upload/:id',
        express.raw({ type: 'application/octet-stream', limit: FILE_CHUNK_MAX }),
        filesHandler(async (req, res) => {
            const up = ownUpload(req);
            if (!up) throw httpError(404, 'La subida expiró o el panel se reinició. Vuelve a subir el archivo.');
            const offset = Number(req.query.offset);
            const chunk = req.body;
            if (!Number.isSafeInteger(offset) || offset < 0) throw httpError(400, 'Offset inválido');
            if (!Buffer.isBuffer(chunk) || chunk.length === 0) throw httpError(400, 'Trozo vacío');
            if (offset > up.received) return res.status(409).json({ error: 'Trozo fuera de orden', received: up.received });
            if (offset + chunk.length > up.size) throw httpError(400, 'El trozo excede el tamaño declarado');

            const fh = await fs.promises.open(up.tmp, 'r+');
            try {
                await fh.write(chunk, 0, chunk.length, offset);
            } finally {
                await fh.close();
            }
            up.received = Math.max(up.received, offset + chunk.length);
            up.last = Date.now();
            res.json({ received: up.received });
        }));

    // Terminar: mueve el archivo a su carpeta (si ya existe uno igual, agrega " (1)")
    router.post('/upload/:id/complete', filesHandler(async (req, res) => {
        const up = ownUpload(req);
        if (!up) throw httpError(404, 'La subida expiró o el panel se reinició.');
        if (up.received !== up.size) throw httpError(400, `Faltan datos: ${up.received} de ${up.size} bytes`);
        // Se vuelve a medir con lo que hay ahora en disco: si ya no cabe, el archivo no entra
        uploads.delete(req.params.id);
        try {
            forgetDirBytes(up.root);
            await opts.reserve(req, up.size + pendingBytes(up.root), { fresh: true });
        } catch (e) {
            await fs.promises.rm(up.tmp, { force: true });
            throw e;
        }
        const dest = await uniqueFilePath(up.dir, up.name);
        await fs.promises.rename(up.tmp, dest);
        forgetDirBytes(up.root);
        opts.audit(req, 'files_upload', rel(req, dest));
        res.json({ ok: true, name: path.basename(dest) });
    }));

    // Cancelar
    router.delete('/upload/:id', filesHandler(async (req, res) => {
        const up = ownUpload(req);
        if (up) {
            uploads.delete(req.params.id);
            await fs.promises.rm(up.tmp, { force: true });
        }
        res.json({ ok: true });
    }));

    // Subidas abandonadas: se borran a las 6 horas sin actividad
    setInterval(() => {
        const now = Date.now();
        for (const [id, up] of uploads) {
            if (now - up.last > 6 * 3600 * 1000) {
                uploads.delete(id);
                fs.promises.rm(up.tmp, { force: true }).catch(() => {});
            }
        }
    }, 10 * 60 * 1000).unref();

    // Lo que tenga el usuario abierto (p. ej. al quitarle el espacio): se cancela todo lo de esa raíz
    const dropUploads = (root) => {
        for (const [id, up] of uploads) {
            if (up.root === root) { uploads.delete(id); fs.promises.rm(up.tmp, { force: true }).catch(() => {}); }
        }
    };

    return { router, download, dropUploads };
}

function fmtMb(bytes) {
    return bytes >= 1024 ** 3 ? `${+(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

const FILE_EDIT_MAX = 2 * 1024 * 1024;  // más que esto no es cómodo de editar en el navegador

// ── Archivos del admin: sesión de GitHub + ID de admin, sin TOTP ──
const adminFiles = createFilesRouter({
    kind: 'admin',
    root: () => FILES_ROOT,
    tmpDir: FILES_TMP,
    maxFileBytes: () => FILE_MAX_BYTES,
    maxUploads: () => 20,
    reserve: async (req, bytes) => {
        const { free } = await filesDisk(FILES_ROOT);
        if (free - bytes < FILE_MIN_FREE_BYTES) {
            throw httpError(507, 'No hay espacio suficiente: se reservan 5 GB libres para el servidor');
        }
    },
    usage: async () => ({ disk: await filesDisk(FILES_ROOT), filesBytes: await dirBytes(FILES_ROOT), reserve: FILE_MIN_FREE_BYTES }),
    linkSub: (req) => req.adminUser.id,
    rootForLink: async (sub) => (ADMIN_GITHUB_IDS.includes(sub) ? FILES_ROOT : null),
    downloadPath: '/api/admin/files/download',
    audit: (req, action, target) => audit(req, action, target),
});
// La descarga va ANTES del router: el enlace lleva su propio token de corta duración
app.get('/admin/files/download', adminFiles.download);
app.use('/admin/files', requireAdmin, adminFiles.router);

// ==========================================
// --- ESPACIOS DE SERVIDOR POR USUARIO ---
// ==========================================
// Un plan que el admin habilita desde la Console: tope de RAM (suma de sus deploys), disco para
// sus archivos y número de deploys. El usuario se identifica igual que en la etiqueta
// deploy.userId: el ID numérico de GitHub (o el de Google si entró con Google), nunca el nickname.
const SPACES_DIR = process.env.SPACES_DIR || path.join(DEPLOYS_DIR, 'spaces');
const SPACES_FILE = path.join(SPACES_DIR, 'spaces.json');
const SPACE_USERS_FILE = path.join(SPACES_DIR, 'users.json');
const SPACES_AUDIT_FILE = path.join(SPACES_DIR, 'audit.log');
const SPACE_FILES_DIR = path.join(SPACES_DIR, 'files');
const SPACE_TMP_DIR = path.join(SPACES_DIR, 'tmp');   // dentro del mismo volumen que files/: el rename es atómico
const SPACE_DEFAULTS = { ramMb: 1024, diskMb: 5120, maxDeploys: 10, maxDomains: 3, maxDbs: 2 };
const SPACE_RANGES = { ramMb: [128, 8192], diskMb: [256, 102400], maxDeploys: [1, 50], maxDomains: [0, 20], maxDbs: [0, 10] };
const SPACE_DEPLOY_MB = 256;        // memoria por deploy si el usuario no pide otra
const SPACE_MIN_DEPLOY_MB = 64;
const GITHUB_LOGIN_RE = /^[A-Za-z0-9-]{1,39}$/;

try {
    fs.mkdirSync(SPACE_FILES_DIR, { recursive: true });
    fs.rmSync(SPACE_TMP_DIR, { recursive: true, force: true });   // subidas a medias de un arranque anterior
    fs.mkdirSync(SPACE_TMP_DIR, { recursive: true });
} catch (e) {
    console.warn('[Spaces] No se pudo preparar la carpeta de espacios:', e.message);
}

function readJsonFile(file) {
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch { return {}; }
}

// Escritura atómica: si el proceso muere a la mitad, el archivo anterior queda intacto
function writeJsonFile(file, data) {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
}

// ── Registro de usuarios (para buscarlos por nickname, correo o nombre) ──
function registerUserLogin(user) {
    if (!user?.id) return;
    try {
        const users = readJsonFile(SPACE_USERS_FILE);
        const id = String(user.id);
        const prev = users[id] || {};
        users[id] = {
            provider: user.provider || prev.provider || 'github',
            login: user.username || prev.login || null,
            email: user.email || prev.email || null,
            name: user.name || prev.name || null,
            avatar: user.avatar || prev.avatar || null,
            lastLogin: new Date().toISOString(),
        };
        writeJsonFile(SPACE_USERS_FILE, users);
        // Si el admin lo preasignó antes de su primer login, el espacio toma sus datos reales
        const spaces = readJsonFile(SPACES_FILE);
        if (spaces[id]) {
            spaces[id] = { ...spaces[id], login: users[id].login || spaces[id].login, email: users[id].email || spaces[id].email };
            writeJsonFile(SPACES_FILE, spaces);
        }
    } catch (e) {
        console.warn('[Spaces] No se pudo registrar el login:', e.message);
    }
}

// ── Almacén de espacios ──
function listSpaces() { return readJsonFile(SPACES_FILE); }
function getSpace(userId) {
    const s = userId == null ? null : listSpaces()[String(userId)];
    return s && s.enabled ? { ...SPACE_DEFAULTS, ...s } : null;
}
function createSpace(data) {
    const spaces = listSpaces();
    spaces[data.userId] = data;
    writeJsonFile(SPACES_FILE, spaces);
    fs.mkdirSync(spaceFilesRoot(data.userId), { recursive: true });
    return data;
}
function updateSpace(userId, patch) {
    const spaces = listSpaces();
    if (!spaces[userId]) return null;
    spaces[userId] = { ...spaces[userId], ...patch, updatedAt: new Date().toISOString() };
    writeJsonFile(SPACES_FILE, spaces);
    return spaces[userId];
}
function deleteSpace(userId) {
    const spaces = listSpaces();
    delete spaces[userId];
    writeJsonFile(SPACES_FILE, spaces);
}

function spaceFilesRoot(userId) {
    const id = String(userId);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw httpError(400, 'Usuario inválido');
    return path.join(SPACE_FILES_DIR, id);
}

// Límites del admin: enteros dentro de rango. Devuelve { values } o { error }.
function parseSpaceLimits(body, base = SPACE_DEFAULTS) {
    const out = {};
    const labels = { ramMb: 'La RAM', diskMb: 'El disco', maxDeploys: 'El máximo de deploys', maxDomains: 'El máximo de dominios', maxDbs: 'El máximo de bases de datos' };
    for (const key of Object.keys(SPACE_RANGES)) {
        const raw = body?.[key];
        const v = raw === undefined || raw === null || raw === '' ? base[key] : Number(raw);
        const [min, max] = SPACE_RANGES[key];
        if (!Number.isInteger(v) || v < min || v > max) return { error: `${labels[key]} debe ser un entero entre ${min} y ${max}` };
        out[key] = v;
    }
    if (body?.note !== undefined) {
        if (typeof body.note !== 'string' || body.note.length > 500) return { error: 'La nota no puede pasar de 500 caracteres' };
        out.note = body.note.trim();
    }
    return { values: out };
}

function spaceAudit(req, action, userId, extra = {}) {
    const admin = req.adminUser?.username || String(req.adminUser?.id || '');
    const line = { ts: new Date().toISOString(), admin, action, userId: String(userId), ...extra };
    try { fs.appendFileSync(SPACES_AUDIT_FILE, JSON.stringify(line) + '\n'); } catch (e) { console.warn('[Spaces] audit.log:', e.message); }
    audit(req, `space_${action}`, String(userId));
}

// ── Deploys y recursos del usuario ──
const SPACE_APP_NAME = /^container-/;
const subdomainOf = (c) => c.Labels['deploy.subdomain'] || c.Names[0].replace('/container-', '').replace(/-backend$|-frontend$/, '');

// Sus deploys (subdominios) con la memoria reservada. Los contenedores anteriores al espacio
// no tienen etiqueta: reservan lo de un deploy normal hasta su próximo deploy.
function userDeploys(userId, containers) {
    const bySub = new Map();
    for (const c of containers) {
        if (!SPACE_APP_NAME.test(c.Names[0].slice(1)) || c.Labels['deploy.userId'] !== String(userId)) continue;
        const sub = subdomainOf(c);
        if (!bySub.has(sub)) bySub.set(sub, { subdomain: sub, containers: [], labeledMb: 0, unlabeled: false });
        const d = bySub.get(sub);
        d.containers.push(c);
        if (c.Labels['deploy.memoryMb']) d.labeledMb += Number(c.Labels['deploy.memoryMb']) || 0;
        else d.unlabeled = true;
    }
    return [...bySub.values()].map(d => ({
        subdomain: d.subdomain,
        containers: d.containers,
        memoryMb: d.labeledMb || (d.unlabeled ? SPACE_DEPLOY_MB : 0),
        limited: !d.unlabeled,
        state: d.containers.some(c => c.State === 'running') ? 'running' : (d.containers[0]?.State || 'unknown'),
    }));
}

/**
 * Antes de desplegar: si el usuario tiene espacio, comprueba suspensión, deploys y RAM y devuelve
 * la memoria que tendrá este deploy. null = usuario sin espacio (límites normales).
 * El subdominio que se redespliega no cuenta: su contenedor se reemplaza.
 */
async function spaceDeployPlan(userId, subdomain, requestedMb) {
    const space = getSpace(userId);
    if (!space) return null;
    if (space.suspended) throw httpError(403, 'Tu espacio está suspendido. Contacta al administrador.');
    const deploys = userDeploys(userId, await docker.listContainers({ all: true }));
    const current = deploys.find(d => d.subdomain === subdomain);
    const others = deploys.filter(d => d.subdomain !== subdomain);
    if (others.length >= space.maxDeploys) {
        throw httpError(409, `Alcanzaste el máximo de ${space.maxDeploys} deploys de tu espacio.`);
    }
    const containers = await docker.listContainers({ all: true });
    const usedMb = spaceReservedMb(userId, containers, subdomain);
    // Control blando de disco: pasarse no detiene nada, pero bloquea deploys nuevos
    const diskUsed = (await spaceDiskUsed(userId, deploys)) + (await spaceDbsDiskUsed(userId, containers));
    if (diskUsed > space.diskMb * 1024 * 1024) {
        throw httpError(409, `Tu espacio superó su disco: usas ${Math.ceil(diskUsed / 1024 / 1024)} MB de ${space.diskMb} MB. Libera espacio para desplegar.`);
    }
    const wanted = Number(requestedMb ?? (current?.limited ? current.memoryMb : SPACE_DEPLOY_MB)) || SPACE_DEPLOY_MB;
    const memoryMb = Math.min(Math.max(Math.round(wanted), SPACE_MIN_DEPLOY_MB), space.ramMb);
    if (usedMb + memoryMb > space.ramMb) {
        throw httpError(409, `RAM insuficiente: usas ${usedMb} MB de ${space.ramMb} MB. Libera un deploy o pide menos memoria.`);
    }
    return { space, memoryMb };
}

// HostConfig y etiquetas de un contenedor de espacio. Memory = MemorySwap: sin swap.
// Sin Privileged: un contenedor privilegiado puede saltarse los límites y tomar el host.
function spaceContainerLimits(memoryMb) {
    const bytes = memoryMb * 1024 * 1024;
    return {
        host: {
            Memory: bytes, MemorySwap: bytes, PidsLimit: 512, NanoCpus: 1_000_000_000,
            SecurityOpt: ['no-new-privileges:true'], Privileged: false,
        },
        labels: { 'deploy.memoryMb': String(memoryMb), 'deploy.space': 'true' },
    };
}

// RAM que usan ahora sus contenedores en marcha (cacheada 5 s para no saturar el socket)
const spaceRamCache = new Map();   // userId → { at, bytes }
async function spaceRamUsed(userId, deploys) {
    const hit = spaceRamCache.get(userId);
    if (hit && Date.now() - hit.at < 5000) return hit.bytes;
    const running = deploys.flatMap(d => d.containers).filter(c => c.State === 'running');
    const sizes = await Promise.all(running.map(async (c) => {
        try {
            const s = await withTimeout(docker.getContainer(c.Id).stats({ stream: false, 'one-shot': true }), 4000);
            const cache = s.memory_stats?.stats?.inactive_file ?? s.memory_stats?.stats?.cache ?? 0;
            return Math.max(0, (s.memory_stats?.usage || 0) - cache);
        } catch { return 0; }
    }));
    const bytes = sizes.reduce((a, b) => a + b, 0);
    spaceRamCache.set(userId, { at: Date.now(), bytes });
    return bytes;
}

// Disco: su carpeta de archivos + sus volúmenes + los sitios estáticos de sus subdominios
async function spaceDiskUsed(userId, deploys, { fresh = false } = {}) {
    let total = await dirBytes(spaceFilesRoot(userId), { fresh });
    total += await userVolumesBytes(userId);   // rutas persistentes y bases automáticas de sus deploys
    for (const d of deploys) {
        const site = path.join(STATIC_SITES_DIR, d.subdomain);
        if (fs.existsSync(site)) total += await dirBytes(site, { fresh });
    }
    return total;
}

// Reserva de RAM: sus deploys + sus bases de datos (cada contenedor con su deploy.memoryMb)
function spaceReservedMb(userId, containers, exceptSubdomain = null) {
    const apps = userDeploys(userId, containers).filter(d => d.subdomain !== exceptSubdomain).reduce((s, d) => s + d.memoryMb, 0);
    const dbs = userDbContainers(userId, containers).reduce((s, c) => s + (Number(c.Labels['deploy.memoryMb']) || 0), 0);
    return apps + dbs;
}

async function spaceUsage(userId, containers) {
    containers = containers || await docker.listContainers({ all: true });
    const deploys = userDeploys(userId, containers);
    const dbContainers = userDbContainers(userId, containers);
    // Para la RAM en uso, las bases se miden igual que los contenedores de las apps
    const ramTargets = [...deploys, { containers: dbContainers }];
    const [ramUsedBytes, diskBytes, dbBytes] = await Promise.all([
        spaceRamUsed(userId, ramTargets), spaceDiskUsed(userId, deploys), spaceDbsDiskUsed(userId, containers),
    ]);
    return {
        deploys: deploys.length,
        ramReservedMb: spaceReservedMb(userId, containers),
        ramUsedBytes,
        diskBytes: diskBytes + dbBytes,
        databases: Object.keys(userSpaceDbs(userId)).length,
        domains: Object.values(readCustomDomains()).filter(d => d.userId === String(userId)).length,
        list: deploys,
    };
}

// Contenedores que corren por un subdominio: la app y, si la tiene, su base de datos
const deployContainerNames = (sub) => [`/container-${sub}`, `/container-${sub}-backend`, `/container-${sub}-frontend`, `/db-${sub}`, `/adminer-${sub}`];

// Suspender: se detienen y no vuelven a arrancar solos (ni al reiniciar Docker) hasta reanudar
async function setUserContainersRunning(userId, running) {
    const containers = await docker.listContainers({ all: true });
    const subs = userDeploys(userId, containers).map(d => d.subdomain);
    let changed = 0;
    // Sus apps (con la base auto-provisionada de cada una) y sus bases propias
    const targets = [
        ...subs.flatMap(sub => containers.filter(x => x.Names.some(n => deployContainerNames(sub).includes(n)))),
        ...userDbContainers(userId, containers),
    ];
    for (const c of targets) {
        const ct = docker.getContainer(c.Id);
        const policy = c.Labels['deploy.role'] === 'database' ? 'unless-stopped' : 'always';
        try {
            await ct.update({ RestartPolicy: { Name: running ? policy : 'no' } });
            // Las bases se detienen con más margen: que cierren limpio
            if (!running && c.State === 'running') { await ct.stop({ t: c.Labels['deploy.role'] === 'database' ? 30 : 10 }); changed++; }
        } catch (e) {
            console.warn(`[Spaces] ${c.Names[0]}: ${e.message}`);
        }
    }
    return changed;
}

// ── Búsqueda de usuarios ──
async function githubUserByLogin(login, token) {
    const r = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, {
        headers: { 'User-Agent': 'StarDest', Accept: 'application/vnd.github+json', ...(token ? { Authorization: `token ${token}` } : {}) },
        signal: AbortSignal.timeout(8000),
    });
    if (r.status === 404) return null;
    if (!r.ok) throw httpError(502, `GitHub respondió ${r.status}; intenta de nuevo en un momento`);
    const u = await r.json();
    return { userId: String(u.id), provider: 'github', login: u.login, name: u.name || u.login, email: u.email || null, avatar: u.avatar_url || null };
}

function registryMatches(q) {
    const users = readJsonFile(SPACE_USERS_FILE);
    const spaces = listSpaces();
    return Object.entries(users)
        .filter(([, u]) => !q || [u.login, u.email, u.name].some(v => v && String(v).toLowerCase().includes(q)))
        .sort((a, b) => String(b[1].lastLogin || '').localeCompare(String(a[1].lastLogin || '')))
        .slice(0, 20)
        .map(([id, u]) => ({ userId: id, provider: u.provider, login: u.login, email: u.email, name: u.name, avatar: u.avatar, lastLogin: u.lastLogin, hasSpace: !!spaces[id] }));
}

// Lo que escribió el admin → usuario. Primero el registro (ID, nickname o correo exactos);
// si no está, se busca el nickname en GitHub (preasignar a alguien que nunca ha entrado).
async function resolveSpaceUser(identifier, adminId) {
    const raw = String(identifier || '').trim();
    if (!raw || raw.length > 254) throw httpError(400, 'Escribe un nickname de GitHub o un correo');
    const users = readJsonFile(SPACE_USERS_FILE);
    if (users[raw]) return { userId: raw, ...users[raw] };
    const lower = raw.toLowerCase();
    const found = Object.entries(users).find(([, u]) => (u.login && u.login.toLowerCase() === lower) || (u.email && u.email.toLowerCase() === lower));
    if (found) return { userId: found[0], ...found[1] };
    if (raw.includes('@')) throw httpError(404, `Nadie con el correo ${raw} ha entrado a StarDest. Búscalo por su nickname de GitHub.`);
    if (!GITHUB_LOGIN_RE.test(raw)) throw httpError(400, 'Nickname de GitHub inválido');
    const gh = await githubUserByLogin(raw, getUserToken(adminId));
    if (!gh) throw httpError(404, `No existe un usuario de GitHub con el nickname "${raw}"`);
    // Al registro, para que aparezca con su avatar aunque todavía no haya entrado
    users[gh.userId] = { provider: 'github', login: gh.login, email: gh.email, name: gh.name, avatar: gh.avatar, lastLogin: users[gh.userId]?.lastLogin || null };
    writeJsonFile(SPACE_USERS_FILE, users);
    return gh;
}

// ── Rate limit de estas rutas (las de archivos mandan muchos trozos seguidos) ──
const spacesLimiter = rateLimit({
    windowMs: 60 * 1000, max: 300,
    keyGenerator: (req) => {
        const u = getRequestUser(req);
        return u?.id ? `u:${u.id}` : ipKeyGenerator(req.headers['cf-connecting-ip'] || req.ip);
    },
    standardHeaders: true, legacyHeaders: false,
    message: { error: 'Demasiadas peticiones, espera un minuto' },
});

// ── API del admin (Console: GitHub admin + TOTP) ──
app.use('/admin/spaces', spacesLimiter);

const publicSpace = (s) => ({
    userId: s.userId, provider: s.provider, login: s.login, email: s.email,
    enabled: s.enabled, suspended: s.suspended, ramMb: s.ramMb, diskMb: s.diskMb, maxDeploys: s.maxDeploys,
    maxDomains: s.maxDomains ?? SPACE_DEFAULTS.maxDomains, maxDbs: s.maxDbs ?? SPACE_DEFAULTS.maxDbs,
    note: s.note || '', createdAt: s.createdAt, createdBy: s.createdBy, suspendedAt: s.suspendedAt || null,
});

app.get('/admin/spaces', ...adminOnly, async (req, res) => {
    try {
        const containers = await docker.listContainers({ all: true });
        const users = readJsonFile(SPACE_USERS_FILE);
        const spaces = Object.values(listSpaces());
        const rows = await Promise.all(spaces.map(async (s) => {
            const usage = await spaceUsage(s.userId, containers);
            const u = users[s.userId] || {};
            return {
                ...publicSpace(s),
                name: u.name || null, avatar: u.avatar || null, lastLogin: u.lastLogin || null,
                usage: { deploys: usage.deploys, ramReservedMb: usage.ramReservedMb, ramUsedBytes: usage.ramUsedBytes, diskBytes: usage.diskBytes, databases: usage.databases, domains: usage.domains },
            };
        }));
        rows.sort((a, b) => String(a.login || a.userId).localeCompare(String(b.login || b.userId)));
        res.json({ spaces: rows, defaults: SPACE_DEFAULTS, ranges: SPACE_RANGES });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/admin/spaces/search', ...adminOnly, async (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase().slice(0, 100);
    const users = registryMatches(q);
    let github = null;
    if (req.query.github === '1') {
        if (!GITHUB_LOGIN_RE.test(q)) return res.status(400).json({ error: 'Nickname de GitHub inválido' });
        try {
            github = await githubUserByLogin(q, getUserToken(req.adminUser.id));
        } catch (e) {
            return res.status(e.status || 502).json({ error: e.message });
        }
        if (github) github.hasSpace = !!listSpaces()[github.userId];
    }
    res.json({ users, github, githubSearched: req.query.github === '1' });
});

app.post('/admin/spaces', ...adminOnly, async (req, res) => {
    try {
        const { values, error } = parseSpaceLimits(req.body);
        if (error) return res.status(400).json({ error });
        const user = await resolveSpaceUser(req.body?.identifier, req.adminUser.id);
        if (listSpaces()[user.userId]) return res.status(409).json({ error: `${user.login || user.email || user.userId} ya tiene un espacio` });
        const space = createSpace({
            userId: String(user.userId),
            provider: user.provider || 'github',
            login: user.login || null,
            email: user.email || null,
            enabled: true,
            suspended: false,
            ramMb: values.ramMb, diskMb: values.diskMb, maxDeploys: values.maxDeploys,
            maxDomains: values.maxDomains, maxDbs: values.maxDbs,
            note: values.note || '',
            createdAt: new Date().toISOString(),
            createdBy: req.adminUser.username || String(req.adminUser.id),
        });
        spaceAudit(req, 'create', space.userId, { login: space.login, ramMb: space.ramMb, diskMb: space.diskMb, maxDeploys: space.maxDeploys, maxDomains: space.maxDomains, maxDbs: space.maxDbs });
        res.status(201).json({ space: publicSpace(space) });
    } catch (e) {
        res.status(e.status || 500).json({ error: e.message });
    }
});

app.put('/admin/spaces/:userId', ...adminOnly, (req, res) => {
    const current = listSpaces()[req.params.userId];
    if (!current) return res.status(404).json({ error: 'Ese usuario no tiene espacio' });
    const { values, error } = parseSpaceLimits(req.body, { ...SPACE_DEFAULTS, ...current });
    if (error) return res.status(400).json({ error });
    const space = updateSpace(req.params.userId, values);
    spaceAudit(req, 'update', space.userId, { ramMb: space.ramMb, diskMb: space.diskMb, maxDeploys: space.maxDeploys, maxDomains: space.maxDomains, maxDbs: space.maxDbs });
    res.json({ space: publicSpace(space) });
});

app.post('/admin/spaces/:userId/suspend', ...adminOnly, async (req, res) => {
    if (!listSpaces()[req.params.userId]) return res.status(404).json({ error: 'Ese usuario no tiene espacio' });
    try {
        const space = updateSpace(req.params.userId, { suspended: true, suspendedAt: new Date().toISOString() });
        const stopped = await setUserContainersRunning(space.userId, false);
        spaceAudit(req, 'suspend', space.userId, { stopped });
        res.json({ space: publicSpace(space), stopped });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Reanudar no arranca nada: el usuario inicia sus deploys desde "Mi espacio" o redespliega
app.post('/admin/spaces/:userId/resume', ...adminOnly, async (req, res) => {
    if (!listSpaces()[req.params.userId]) return res.status(404).json({ error: 'Ese usuario no tiene espacio' });
    try {
        const space = updateSpace(req.params.userId, { suspended: false, suspendedAt: null });
        await setUserContainersRunning(space.userId, true);
        spaceAudit(req, 'resume', space.userId);
        res.json({ space: publicSpace(space) });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Sin purge: el usuario vuelve a los límites normales y conserva archivos y contenedores.
// Con purge=true: se borran también sus archivos y todos sus deploys (con bases de datos).
app.delete('/admin/spaces/:userId', ...adminOnly, async (req, res) => {
    const space = listSpaces()[req.params.userId];
    if (!space) return res.status(404).json({ error: 'Ese usuario no tiene espacio' });
    const purge = req.query.purge === 'true';
    try {
        let removed = [];
        let extras = { databases: 0, domains: 0 };
        if (purge) {
            const containers = await docker.listContainers({ all: true });
            for (const d of userDeploys(space.userId, containers)) removed.push(...await removeDeployContainers(d.subdomain, containers, { purgeData: true }));
            extras = await purgeSpaceExtras(space.userId);
            const root = spaceFilesRoot(space.userId);
            spaceFiles.dropUploads(root);
            fs.rmSync(root, { recursive: true, force: true });
            forgetDirBytes(root);
        } else if (space.suspended) {
            await setUserContainersRunning(space.userId, true);   // ya no hay suspensión que mantener
        }
        deleteSpace(space.userId);
        spaceAudit(req, purge ? 'delete_purge' : 'delete', space.userId, { removedContainers: removed.length, removedDatabases: extras.databases, removedDomains: extras.domains });
        res.json({ ok: true, purged: purge, removedContainers: removed.length, removedDatabases: extras.databases, removedDomains: extras.domains });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ── API del usuario (su sesión normal, solo su propio espacio) ──
app.use('/space', spacesLimiter);

app.get('/space', requireAuth, async (req, res) => {
    const space = getSpace(req.user.id);
    if (!space) return res.status(404).json({ error: 'No tienes un espacio' });
    try {
        const usage = await spaceUsage(space.userId);
        // ¿Alguno lo mató Docker por pasarse de memoria?
        const deploys = await Promise.all(usage.list.map(async (d) => ({
            subdomain: d.subdomain,
            memoryMb: d.memoryMb,
            limited: d.limited,
            state: d.state,
            oomKilled: d.state !== 'running' && (await Promise.all(d.containers.map(c => containerOomKilled(c.Id)))).some(Boolean),
        })));
        res.set('Cache-Control', 'no-store');
        res.json({
            space: {
                ramMb: space.ramMb, diskMb: space.diskMb, maxDeploys: space.maxDeploys, maxDomains: space.maxDomains, maxDbs: space.maxDbs,
                suspended: !!space.suspended, createdAt: space.createdAt,
            },
            usage: {
                deploys: usage.deploys, ramReservedMb: usage.ramReservedMb, ramUsedBytes: usage.ramUsedBytes, diskBytes: usage.diskBytes,
                databases: usage.databases, domains: usage.domains,
            },
            deploys,
            defaults: { memoryMb: SPACE_DEPLOY_MB, minMemoryMb: SPACE_MIN_DEPLOY_MB },
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Iniciar un deploy propio detenido (tras una suspensión, por ejemplo)
app.post('/space/deploys/:subdomain/start', requireAuth, async (req, res) => {
    const space = getSpace(req.user.id);
    if (!space) return res.status(404).json({ error: 'No tienes un espacio' });
    if (space.suspended) return res.status(403).json({ error: 'Tu espacio está suspendido. Contacta al administrador.' });
    try {
        const containers = await docker.listContainers({ all: true });
        const d = userDeploys(space.userId, containers).find(x => x.subdomain === req.params.subdomain);
        if (!d) return res.status(404).json({ error: 'Deploy no encontrado' });
        let started = 0;
        for (const c of containers.filter(x => x.Names.some(n => deployContainerNames(d.subdomain).includes(n)))) {
            if (c.State === 'running') continue;
            await docker.getContainer(c.Id).start();
            started++;
        }
        res.json({ ok: true, started });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Gestor de archivos propio: la misma lógica que Archivos, con la carpeta y la cuota del usuario
function requireSpaceFiles(req, res, next) {
    const user = getRequestUser(req);
    const space = user && getSpace(user.id);
    if (!space) return res.status(404).json({ error: 'No tienes un espacio' });
    req.user = user;
    req.space = space;
    req.spaceRoot = spaceFilesRoot(space.userId);
    try { fs.mkdirSync(req.spaceRoot, { recursive: true }); } catch { /* lo reporta la operación */ }
    next();
}

async function reserveSpaceDisk(req, bytes, { fresh = false } = {}) {
    const containers = await docker.listContainers({ all: true });
    const deploys = userDeploys(req.space.userId, containers);
    const used = (await spaceDiskUsed(req.space.userId, deploys, { fresh })) + (await spaceDbsDiskUsed(req.space.userId, containers));
    const limit = req.space.diskMb * 1024 * 1024;
    if (used + bytes > limit) {
        throw httpError(413, `Sin espacio: usas ${Math.ceil(used / 1024 / 1024)} MB de ${req.space.diskMb} MB`);
    }
    // El disco real del servidor también tiene que alcanzar
    const { free } = await filesDisk(req.spaceRoot);
    if (free - bytes < FILE_MIN_FREE_BYTES) throw httpError(507, 'El servidor no tiene espacio libre ahora. Avísale al administrador.');
}

const spaceFiles = createFilesRouter({
    kind: 'space',
    root: (req) => req.spaceRoot,
    tmpDir: SPACE_TMP_DIR,
    maxFileBytes: (req) => req.space.diskMb * 1024 * 1024,
    maxUploads: () => 5,
    reserve: reserveSpaceDisk,
    usage: async (req) => {
        const containers = await docker.listContainers({ all: true });
        const deploys = userDeploys(req.space.userId, containers);
        const used = (await spaceDiskUsed(req.space.userId, deploys)) + (await spaceDbsDiskUsed(req.space.userId, containers));
        return { quota: { used, limit: req.space.diskMb * 1024 * 1024 }, filesBytes: await dirBytes(req.spaceRoot) };
    },
    linkSub: (req) => req.space.userId,
    rootForLink: async (sub) => (getSpace(sub) ? spaceFilesRoot(sub) : null),
    downloadPath: '/api/space/files/download',
    audit: () => {},   // solo se auditan las acciones del admin; nunca el contenido
});
app.get('/space/files/download', spaceFiles.download);
app.use('/space/files', requireSpaceFiles, spaceFiles.router);

// State.OOMKilled solo sale en inspect (listContainers no lo trae). Cacheado 10 s.
const oomCache = new Map();
async function containerOomKilled(id) {
    const hit = oomCache.get(id);
    if (hit && Date.now() - hit.at < 10000) return hit.v;
    let v = false;
    try { v = !!(await docker.getContainer(id).inspect()).State?.OOMKilled; } catch { v = false; }
    oomCache.set(id, { at: Date.now(), v });
    return v;
}

// ==========================================
// --- ESPACIOS (2): CONTROL DE APPS, DOMINIOS PROPIOS Y BASES DE DATOS ---
// ==========================================
const { PassThrough } = require('stream');
const zlib = require('zlib');
const dnsPromises = require('dns').promises;

const SPACE_DBS_FILE = path.join(SPACES_DIR, 'databases.json');
const SPACE_DB_ENGINES = {
    postgres: { image: 'postgres:16-alpine', port: 5432, minMb: 256, scheme: 'postgresql', label: 'PostgreSQL 16' },
    mariadb:  { image: 'mariadb:11',         port: 3306, minMb: 384, scheme: 'mysql',      label: 'MariaDB 11 (MySQL)' },
};
const SPACE_DB_NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
const SPACE_LOG_MAX_BYTES = 1024 * 1024;
const SPACE_BACKUP_TIMEOUT_MS = Number(process.env.SPACE_BACKUP_TIMEOUT_MS) || 90 * 1000;   // Cloudflare corta a los 100 s sin respuesta

const spaceNetName = (userId) => `space-net-${userId}`;
const spaceDbContainerName = (userId, name) => `spacedb-${userId}-${name}`;
const spaceDbVolumeName = (userId, name) => `spacedb-${userId}-${name}-data`;

// ── Guard de propiedad: TODA acción sobre un contenedor pasa por aquí ──
// Solo contenedores de StarDest (con deploy.userId). Ni el admin opera por aquí sobre Traefik,
// cloudflared o el panel: para eso está la Console. 404 (no 403) para no revelar que existe.
async function assertCanManage(req, containerId, { kind = 'any' } = {}) {
    if (typeof containerId !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(containerId)) throw httpError(404, 'No encontrado');
    const c = docker.getContainer(containerId);
    let info;
    try { info = await c.inspect(); } catch { throw httpError(404, 'No encontrado'); }
    const labels = info.Config?.Labels || {};
    const name = String(info.Name || '').replace(/^\//, '');
    if (!labels['deploy.userId']) throw httpError(404, 'No encontrado');
    if (['infra', 'panel', 'system'].includes(labels['deploy.role'])) throw httpError(403, 'No permitido');
    if (!isAdminUser(req.user) && labels['deploy.userId'] !== String(req.user.id)) throw httpError(404, 'No encontrado');
    const isDb = labels['deploy.role'] === 'database';
    if (kind === 'app' && (isDb || !/^container-/.test(name))) throw httpError(404, 'No encontrado');
    if (kind === 'database' && !isDb) throw httpError(404, 'No encontrado');
    return { c, info, labels, name, subdomain: labels['deploy.subdomain'] || name.replace(/^container-/, '').replace(/-(backend|frontend)$/, '') };
}

// Middleware: el usuario tiene espacio (activo). req.space queda disponible.
function requireSpace(req, res, next) {
    const space = getSpace(req.user.id);
    if (!space) return res.status(404).json({ error: 'No tienes un espacio' });
    req.space = { ...SPACE_DEFAULTS, ...space };
    next();
}
const spaceHandler = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (e) {
        if (!res.headersSent) res.status(e.status || 500).json({ error: e.status ? e.message : 'Error interno' });
        if (!e.status) console.warn('[Spaces]', e.message);
    }
};
const notSuspended = (req) => { if (req.space.suspended) throw httpError(403, 'Tu espacio está suspendido. Contacta al administrador.'); };

// Acciones: 30 por minuto por usuario (evita bucles de reinicio)
const spaceActionLimiter = rateLimit({
    windowMs: 60 * 1000, max: 30,
    keyGenerator: (req) => `u:${req.user?.id}`,
    skip: (req) => req.method === 'GET',
    standardHeaders: true, legacyHeaders: false,
    message: { error: 'Demasiadas acciones seguidas, espera un minuto' },
});
const spaceApi = [requireAuth, requireSpace, spaceActionLimiter];

// ── Logs: texto plano, sin secretos ──
// Valores de variables que no deben salir en los logs (las del usuario y las credenciales de BD)
function secretValuesFor(info) {
    const values = new Set();
    for (const e of info.Config?.Env || []) {
        const i = e.indexOf('='); if (i < 0) continue;
        const key = e.slice(0, i), value = e.slice(i + 1);
        if (value.length >= 6 && !/^(PATH|HOME|HOSTNAME|NODE_VERSION|YARN_VERSION|LANG|TERM|PORT|NODE_ENV)$/.test(key)) values.add(value);
    }
    const sub = info.Config?.Labels?.['deploy.subdomain'];
    if (sub) for (const v of getDeployEnv(sub)) if (v.value.length >= 6) values.add(v.value);
    return [...values].sort((a, b) => b.length - a.length);
}
function cleanLogText(text, secrets) {
    let out = String(text)
        .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '')            // códigos de color ANSI
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
    for (const s of secrets) out = out.split(s).join('••••');
    return out;
}

// ── Red privada del usuario (sus apps ↔ sus bases) ──
async function spaceNetworkExists(userId) {
    const nets = await docker.listNetworks({ filters: { name: [spaceNetName(userId)] } });
    return nets.some(n => n.Name === spaceNetName(userId));
}
async function ensureSpaceNetwork(userId) {
    if (await spaceNetworkExists(userId)) return;
    await docker.createNetwork({
        Name: spaceNetName(userId), Driver: 'bridge', Internal: false, CheckDuplicate: true,
        Labels: { 'deploy.userId': String(userId), 'deploy.role': 'space-network' },
    });
}
// Conecta un contenedor de app a la red privada (si el usuario ya tiene una). Idempotente.
async function attachToSpaceNetwork(userId, containerId) {
    if (!(await spaceNetworkExists(userId))) return false;
    try {
        await docker.getNetwork(spaceNetName(userId)).connect({ Container: containerId });
    } catch (e) {
        if (!/already exists|already attached|endpoint with name/i.test(e.message)) throw e;
    }
    return true;
}

// ── Exec dentro de un contenedor (medir tamaño, respaldos) ──
async function execIn(containerId, cmd, { env = [], timeoutMs = 15000, stdout } = {}) {
    const exec = await docker.getContainer(containerId).exec({ Cmd: cmd, Env: env, AttachStdout: true, AttachStderr: true });
    const stream = await exec.start({ hijack: true, stdin: false });
    const out = stdout || new PassThrough();
    const err = new PassThrough();
    const chunks = [], errChunks = [];
    if (!stdout) out.on('data', d => chunks.push(d));
    err.on('data', d => { if (errChunks.length < 50) errChunks.push(d); });
    docker.modem.demuxStream(stream, out, err);
    await new Promise((resolve, reject) => {
        const t = setTimeout(() => { stream.destroy(); reject(httpError(504, 'TIMEOUT')); }, timeoutMs);
        stream.on('end', () => { clearTimeout(t); resolve(); });
        stream.on('close', () => { clearTimeout(t); resolve(); });
        stream.on('error', (e) => { clearTimeout(t); reject(e); });
    });
    const { ExitCode } = await exec.inspect();
    return { code: ExitCode, stdout: Buffer.concat(chunks).toString('utf8'), stderr: Buffer.concat(errChunks).toString('utf8') };
}

// ── Almacén de bases de datos (contraseña cifrada con la misma clave AES-256-GCM que las variables) ──
function readSpaceDbs() { return readJsonFile(SPACE_DBS_FILE); }
function writeSpaceDbs(data) { writeJsonFile(SPACE_DBS_FILE, data); }
function userSpaceDbs(userId) { return readSpaceDbs()[String(userId)] || {}; }
function dbPassword(meta) { return envDecrypt(meta.passwordEnc); }

// Contenedores de base del usuario (etiqueta deploy.role=database)
function userDbContainers(userId, containers) {
    return containers.filter(c => c.Labels['deploy.role'] === 'database' && c.Labels['deploy.userId'] === String(userId));
}

// Tamaño de una base, medido desde dentro (el panel no puede leer sus archivos). Cacheado 60 s.
const dbSizeCache = new Map();   // contenedor → { at, bytes }
async function spaceDbSize(userId, name, meta, state) {
    const cname = spaceDbContainerName(userId, name);
    const hit = dbSizeCache.get(cname);
    if (hit && (Date.now() - hit.at < 60000 || state !== 'running')) return hit.bytes;
    if (state !== 'running') return hit?.bytes || 0;
    try {
        const pass = dbPassword(meta);
        const r = meta.engine === 'postgres'
            ? await execIn(cname, ['psql', '-U', 'app', '-d', meta.dbName, '-tAc', 'SELECT pg_database_size(current_database())'], { env: [`PGPASSWORD=${pass}`] })
            : await execIn(cname, ['mariadb', '-uapp', '-N', '-e', 'SELECT COALESCE(SUM(data_length+index_length),0) FROM information_schema.tables WHERE table_schema=DATABASE()', meta.dbName], { env: [`MYSQL_PWD=${pass}`] });
        const bytes = Number(String(r.stdout).trim()) || 0;
        dbSizeCache.set(cname, { at: Date.now(), bytes });
        return bytes;
    } catch {
        return hit?.bytes || 0;
    }
}
async function spaceDbsDiskUsed(userId, containers) {
    const dbs = userSpaceDbs(userId);
    let total = 0;
    for (const [name, meta] of Object.entries(dbs)) {
        const c = containers.find(x => x.Names[0] === `/${spaceDbContainerName(userId, name)}`);
        total += await spaceDbSize(userId, name, meta, c?.State);
    }
    return total;
}

// ── Dominios ──
const SPACE_DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
const domainTarget = (subdomain) => (process.env.CUSTOM_DOMAIN_TARGET || '{sub}.stardest.com').replace('{sub}', subdomain);
const isDomainVerified = (d) => d.verified !== false;   // los registros de antes (sin el campo) se tratan como verificados

// ¿El contenedor ya tiene el router de este dominio? (activo = verificado y aplicado en el último deploy)
function domainActive(domain, containers, subdomain) {
    return containers.some(c => (c.Names.includes(`/container-${subdomain}`) || c.Names.includes(`/container-${subdomain}-frontend`))
        && Object.values(c.Labels).some(v => v === `Host(\`${domain}\`)`));
}

function spaceDomainView(domain, d, containers) {
    const verified = isDomainVerified(d);
    return {
        domain,
        subdomain: d.subdomain,
        status: !verified ? 'pending' : domainActive(domain, containers, d.subdomain) ? 'active' : 'verified',
        createdAt: d.createdAt || d.addedAt || null,
        dns: {
            txt: { name: `_stardest-verify.${domain}`, value: `stardest-${d.token || ''}` },
            target: { type: 'CNAME', name: domain, value: domainTarget(d.subdomain) },
        },
    };
}

// ── Redeploy con los datos guardados (repo, rama, carpeta y memoria del contenedor actual) ──
const spaceRedeploying = new Set();
async function spaceRedeploy(req, subdomain, reason = 'space') {
    const containers = await docker.listContainers({ all: true });
    const app = userDeploys(req.space.userId, containers).find(d => d.subdomain === subdomain);
    if (!app) throw httpError(404, 'No encontrado');
    const L = app.containers[0].Labels;
    if (!L['deploy.repo'] || L['deploy.repo'] === 'zip-upload') throw httpError(400, 'Este deploy no tiene un repositorio para volver a construir');
    if (spaceRedeploying.has(subdomain)) throw httpError(409, 'Ese deploy ya se está construyendo');
    const rate = isAdminUser(req.user) ? { allowed: true } : canDeploy(String(req.space.userId));
    if (!rate.allowed) throw httpError(429, rate.reason);
    if (deploysPaused && !isAdminUser(req.user)) throw httpError(503, 'StarDest está en mantenimiento. Intenta de nuevo en unos minutos.');

    const userId = String(req.space.userId), userEmail = L['deploy.userEmail'] || 'anonymous';
    const job = { repoUrl: L['deploy.repo'], branch: L['deploy.branch'] || 'main', rootDir: L['deploy.rootDir'] || null };
    spaceRedeploying.add(subdomain);
    startDeployTracking(userId);
    recordDeployEvent('start', { subdomain, userId, userEmail, repoUrl: job.repoUrl, branch: job.branch, source: reason });
    // En segundo plano: un build tarda más que el límite de Cloudflare. El progreso sale por /deploy-logs.
    deployApp(job.repoUrl, subdomain, job.branch, userId, userEmail, job.rootDir, {})
        .then((url) => {
            recordDeployEvent('success', { subdomain, userId, userEmail, repoUrl: job.repoUrl, source: reason });
            emitDeployLog(subdomain, { type: 'done', url, ts: Date.now() });
        })
        .catch((e) => {
            recordDeployEvent('error', { subdomain, userId, userEmail, repoUrl: job.repoUrl, error: e.message, source: reason });
            emitDeployLog(subdomain, { type: 'fail', message: e.message, ts: Date.now() });
        })
        .finally(() => { spaceRedeploying.delete(subdomain); endDeployTracking(userId); });
}

// ══════════════ Parte A: control de sus apps ══════════════
app.get('/space/apps', ...spaceApi, spaceHandler(async (req, res) => {
    const containers = await docker.listContainers({ all: true });
    const domains = readCustomDomains();
    const apps = await Promise.all(userDeploys(req.space.userId, containers).map(async (d) => ({
        subdomain: d.subdomain,
        memoryMb: d.memoryMb,
        limited: d.limited,
        repo: d.containers[0].Labels['deploy.repo'] || null,
        branch: d.containers[0].Labels['deploy.branch'] || null,
        building: spaceRedeploying.has(d.subdomain),
        envCount: getDeployEnv(d.subdomain).length,
        domains: Object.entries(domains).filter(([, v]) => v.subdomain === d.subdomain).map(([domain]) => domain),
        containers: await Promise.all(d.containers.map(async (c) => ({
            id: c.Id,
            name: c.Names[0].slice(1),
            role: c.Labels['deploy.role'] || 'app',
            state: c.State,
            status: c.Status,
            oomKilled: c.State !== 'running' && await containerOomKilled(c.Id),
        }))),
    })));
    res.set('Cache-Control', 'no-store');
    res.json({ apps, suspended: !!req.space.suspended });
}));

// Iniciar / detener / reiniciar (también sirve para sus bases: mismo guard)
// (Express 5 no acepta regex en los parámetros: una ruta por acción)
const spaceAppAction = (action) => spaceHandler(async (req, res) => {
    const { c, info, name } = await assertCanManage(req, req.params.id);
    if (action !== 'stop') notSuspended(req);   // detener nunca hace daño
    // Iniciar no recalcula RAM: un contenedor detenido ya cuenta en su reserva
    if (action === 'start' && info.State?.Running) return res.json({ ok: true, state: 'running' });
    if (action === 'stop' && !info.State?.Running) return res.json({ ok: true, state: 'exited' });
    await (action === 'stop' ? c.stop({ t: 10 }) : c[action]());
    oomCache.delete(info.Id);
    console.log(`[Spaces] ${req.user.id}: ${action} ${name}`);
    res.json({ ok: true });
});
for (const action of ['start', 'stop', 'restart']) app.post(`/space/apps/:id/${action}`, ...spaceApi, spaceAppAction(action));

app.get('/space/apps/:id/logs', ...spaceApi, spaceHandler(async (req, res) => {
    const { c, info } = await assertCanManage(req, req.params.id);
    const tail = Math.min(Math.max(parseInt(req.query.tail, 10) || 200, 1), 1000);
    const buf = await c.logs({ stdout: true, stderr: true, tail, timestamps: true });
    let text = cleanLogText(demuxDockerLogs(buf), secretValuesFor(info));
    let truncated = false;
    if (Buffer.byteLength(text) > SPACE_LOG_MAX_BYTES) {       // se quedan las líneas más recientes
        text = Buffer.from(text).subarray(-SPACE_LOG_MAX_BYTES).toString('utf8').replace(/^[^\n]*\n/, '');
        truncated = true;
    }
    res.set('Cache-Control', 'no-store');
    res.json({ logs: text, truncated });
}));

// Logs en vivo (SSE) con latido cada 20 s
app.get('/space/apps/:id/logs/stream', requireAuth, requireSpace, spaceHandler(async (req, res) => {
    const { c, info } = await assertCanManage(req, req.params.id);
    const secrets = secretValuesFor(info);
    const stream = await c.logs({ follow: true, stdout: true, stderr: true, tail: 100, timestamps: true });
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    let pending = '';
    const sink = new PassThrough();
    sink.on('data', (d) => {
        const lines = (pending + d.toString('utf8')).split('\n');
        pending = lines.pop();
        for (const line of lines) res.write(`data: ${JSON.stringify(cleanLogText(line, secrets).slice(0, 8192))}\n\n`);
    });
    if (info.Config?.Tty) stream.pipe(sink);
    else docker.modem.demuxStream(stream, sink, sink);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* conexión cerrada */ } }, 20000);
    const stop = () => { clearInterval(ping); try { stream.destroy(); } catch { /* ya cerrado */ } };
    stream.on('end', () => { res.write('event: end\ndata: {}\n\n'); stop(); res.end(); });
    stream.on('error', stop);
    req.on('close', stop);
}));

// Variables (el mismo almacén cifrado del formulario y del Dashboard)
app.get('/space/apps/:id/env', ...spaceApi, spaceHandler(async (req, res) => {
    const { subdomain } = await assertCanManage(req, req.params.id, { kind: 'app' });
    res.set('Cache-Control', 'no-store');
    res.json({ vars: getDeployEnv(subdomain) });
}));
app.put('/space/apps/:id/env', ...spaceApi, spaceHandler(async (req, res) => {
    const { subdomain } = await assertCanManage(req, req.params.id, { kind: 'app' });
    let vars;
    if (typeof req.body?.raw === 'string') vars = parseEnv(req.body.raw).vars.map(({ key, value }) => ({ key, value }));
    else if (Array.isArray(req.body?.vars)) vars = envFromBody(req.body.vars);
    else throw httpError(400, 'Falta "vars" o "raw"');
    const problems = validateEnv(vars);
    if (problems.length) throw httpError(400, problems[0]);
    setDeployEnv(subdomain, String(req.space.userId), vars);
    res.json({ saved: new Set(vars.map(v => v.key)).size });
}));

app.post('/space/apps/:id/redeploy', ...spaceApi, spaceHandler(async (req, res) => {
    notSuspended(req);
    const { subdomain } = await assertCanManage(req, req.params.id, { kind: 'app' });
    await spaceRedeploy(req, subdomain);
    res.status(202).json({ ok: true, subdomain, logs: `/api/deploy-logs/${subdomain}` });
}));

app.delete('/space/apps/:id', ...spaceApi, spaceHandler(async (req, res) => {
    const { subdomain } = await assertCanManage(req, req.params.id, { kind: 'app' });
    // También borra sus dominios, variables y secreto; sus datos solo si se pide
    const removed = await removeDeployContainers(subdomain, undefined, { purgeData: wantsPurgeData(req) });
    console.log(`[Spaces] ${req.user.id}: deploy ${subdomain} borrado`);
    res.json({ ok: true, removed });
}));

// ══════════════ Parte B: dominios propios ══════════════
app.get('/space/domains', ...spaceApi, spaceHandler(async (req, res) => {
    const containers = await docker.listContainers({ all: true });
    const mine = Object.entries(readCustomDomains()).filter(([, v]) => v.userId === String(req.space.userId));
    res.set('Cache-Control', 'no-store');
    res.json({ domains: mine.map(([domain, d]) => spaceDomainView(domain, d, containers)), max: req.space.maxDomains });
}));

app.post('/space/domains', ...spaceApi, spaceHandler(async (req, res) => {
    const domain = String(req.body?.domain || '').trim().toLowerCase().replace(/\.$/, '');
    if (!SPACE_DOMAIN_RE.test(domain)) throw httpError(400, 'Dominio inválido: usa algo como app.midominio.com');
    if (domain === 'stardest.com' || domain.endsWith('.stardest.com')) throw httpError(400, 'Los dominios de stardest.com no se pueden agregar');
    if (domain === 'localhost' || domain.endsWith('.localhost')) throw httpError(400, 'Dominio inválido');
    const { subdomain } = await assertCanManage(req, String(req.body?.appId || ''), { kind: 'app' });
    const domains = readCustomDomains();
    if (domains[domain]) throw httpError(409, 'Ese dominio ya está registrado en StarDest');
    const count = Object.values(domains).filter(d => d.userId === String(req.space.userId)).length;
    if (count >= req.space.maxDomains) throw httpError(409, `Tu espacio permite ${req.space.maxDomains} dominios`);
    domains[domain] = {
        subdomain, userId: String(req.space.userId), verified: false,
        token: crypto.randomBytes(16).toString('hex'), createdAt: new Date().toISOString(),
    };
    writeCustomDomains(domains);
    const containers = await docker.listContainers({ all: true });
    res.status(201).json({ domain: spaceDomainView(domain, domains[domain], containers) });
}));

app.post('/space/domains/:domain/verify', ...spaceApi, spaceHandler(async (req, res) => {
    const domain = String(req.params.domain).toLowerCase();
    const domains = readCustomDomains();
    const d = domains[domain];
    if (!d || d.userId !== String(req.space.userId)) throw httpError(404, 'Dominio no encontrado');
    if (!isDomainVerified(d)) {
        let records = [];
        try { records = (await dnsPromises.resolveTxt(`_stardest-verify.${domain}`)).map(parts => parts.join('')); }
        catch { records = []; }
        if (!records.includes(`stardest-${d.token}`)) {
            return res.status(409).json({ error: `No se encontró el registro TXT en _stardest-verify.${domain}. Si lo acabas de crear, espera unos minutos.`, status: 'pending' });
        }
        d.verified = true;
        d.verifiedAt = new Date().toISOString();
        writeCustomDomains(domains);
    }
    // Los routers de Traefik salen de las etiquetas del contenedor: se aplican al volver a desplegar
    let redeploying = false;
    if (!req.space.suspended) {
        try { await spaceRedeploy(req, d.subdomain, 'domain'); redeploying = true; }
        catch (e) { if (e.status !== 409) return res.json({ verified: true, redeploying: false, warning: `Verificado. Para activarlo, redespliega ${d.subdomain}: ${e.message}` }); }
    }
    res.json({ verified: true, redeploying });
}));

app.delete('/space/domains/:domain', ...spaceApi, spaceHandler(async (req, res) => {
    const domain = String(req.params.domain).toLowerCase();
    const domains = readCustomDomains();
    const d = domains[domain];
    if (!d || d.userId !== String(req.space.userId)) throw httpError(404, 'Dominio no encontrado');
    const wasActive = domainActive(domain, await docker.listContainers({ all: true }), d.subdomain);
    delete domains[domain];
    writeCustomDomains(domains);
    // Quitar su router: el contenedor se vuelve a crear sin esa etiqueta
    let redeploying = false;
    if (wasActive && !req.space.suspended) {
        try { await spaceRedeploy(req, d.subdomain, 'domain'); redeploying = true; } catch { redeploying = false; }
    }
    res.json({ ok: true, redeploying });
}));

// ══════════════ Parte C: bases de datos propias ══════════════
async function spaceDbView(userId, name, meta, containers) {
    const c = containers.find(x => x.Names[0] === `/${spaceDbContainerName(userId, name)}`);
    return {
        name,
        engine: meta.engine,
        engineLabel: SPACE_DB_ENGINES[meta.engine]?.label || meta.engine,
        memoryMb: meta.memoryMb,
        id: c?.Id || null,
        state: c?.State || 'missing',
        status: c?.Status || '',
        sizeBytes: await spaceDbSize(userId, name, meta, c?.State),
        host: spaceDbContainerName(userId, name),
        port: SPACE_DB_ENGINES[meta.engine]?.port,
        createdAt: meta.createdAt,
    };
}

function getOwnDb(req) {
    const name = String(req.params.name || '');
    const meta = SPACE_DB_NAME_RE.test(name) ? userSpaceDbs(req.space.userId)[name] : null;
    if (!meta) throw httpError(404, 'Base de datos no encontrada');
    return { name, meta, cname: spaceDbContainerName(req.space.userId, name) };
}

app.get('/space/databases', ...spaceApi, spaceHandler(async (req, res) => {
    const containers = await docker.listContainers({ all: true });
    const dbs = userSpaceDbs(req.space.userId);
    const usage = await spaceUsage(req.space.userId, containers);
    res.set('Cache-Control', 'no-store');
    res.json({
        databases: await Promise.all(Object.entries(dbs).map(([name, meta]) => spaceDbView(req.space.userId, name, meta, containers))),
        max: req.space.maxDbs,
        ramLeftMb: Math.max(0, req.space.ramMb - usage.ramReservedMb),
        engines: Object.fromEntries(Object.entries(SPACE_DB_ENGINES).map(([k, v]) => [k, { label: v.label, minMb: v.minMb }])),
    });
}));

app.post('/space/databases', ...spaceApi, spaceHandler(async (req, res) => {
    notSuspended(req);
    const userId = String(req.space.userId);
    const name = String(req.body?.name || '');
    const engine = String(req.body?.engine || '');
    const spec = SPACE_DB_ENGINES[engine];
    if (!SPACE_DB_NAME_RE.test(name)) throw httpError(400, 'Nombre inválido: minúsculas, números y guiones, empezando con letra (2 a 31 caracteres)');
    if (!spec) throw httpError(400, 'Motor no permitido: postgres o mariadb');
    const dbs = userSpaceDbs(userId);
    if (dbs[name]) throw httpError(409, 'Ya tienes una base con ese nombre');
    if (Object.keys(dbs).length >= req.space.maxDbs) throw httpError(409, `Tu espacio permite ${req.space.maxDbs} bases de datos`);
    const memoryMb = req.body?.memoryMb === undefined || req.body?.memoryMb === '' ? spec.minMb : Number(req.body.memoryMb);
    if (!Number.isInteger(memoryMb) || memoryMb < spec.minMb || memoryMb > req.space.ramMb) {
        throw httpError(400, `La memoria de ${spec.label} debe ser un entero entre ${spec.minMb} y ${req.space.ramMb} MB`);
    }
    const containers = await docker.listContainers({ all: true });
    const usage = await spaceUsage(userId, containers);
    if (usage.ramReservedMb + memoryMb > req.space.ramMb) {
        throw httpError(409, `RAM insuficiente: usas ${usage.ramReservedMb} MB de ${req.space.ramMb} MB. Libera un deploy o pide menos memoria.`);
    }

    // La imagen se descarga antes (ver instrucciones del servidor): bajarla aquí pasaría del límite de Cloudflare
    try { await docker.getImage(spec.image).inspect(); }
    catch {
        docker.pull(spec.image, (err, stream) => { if (!err) docker.modem.followProgress(stream, () => {}); });
        throw httpError(503, `El servidor está descargando ${spec.image}. Intenta de nuevo en un par de minutos.`);
    }

    const password = crypto.randomBytes(24).toString('base64url');   // 32 caracteres, seguros en una URL
    const dbName = name.replace(/-/g, '_');
    const cname = spaceDbContainerName(userId, name);
    const volume = spaceDbVolumeName(userId, name);
    const env = engine === 'postgres'
        ? ['POSTGRES_USER=app', `POSTGRES_PASSWORD=${password}`, `POSTGRES_DB=${dbName}`, 'PGDATA=/var/lib/postgresql/data/pgdata']
        : ['MARIADB_USER=app', `MARIADB_PASSWORD=${password}`, `MARIADB_DATABASE=${dbName}`, 'MARIADB_RANDOM_ROOT_PASSWORD=1'];
    const healthcheck = engine === 'postgres'
        ? ['CMD-SHELL', `pg_isready -U app -d ${dbName}`]
        : ['CMD', 'healthcheck.sh', '--connect', '--innodb_initialized'];
    const limits = spaceContainerLimits(memoryMb);

    // Se guarda primero (cifrada): si el panel se cae a la mitad, la contraseña no se pierde
    const all = readSpaceDbs();
    all[userId] = { ...(all[userId] || {}), [name]: { engine, memoryMb, dbName, user: 'app', passwordEnc: envEncrypt(password), container: cname, volume, createdAt: new Date().toISOString() } };
    writeSpaceDbs(all);
    try {
        await ensureSpaceNetwork(userId);
        await docker.createVolume({ Name: volume, Labels: { 'deploy.userId': userId, 'deploy.role': 'database-data' } });
        const c = await docker.createContainer({
            Image: spec.image,
            name: cname,
            Env: env,
            Healthcheck: { Test: healthcheck, Interval: 10e9, Timeout: 5e9, Retries: 5, StartPeriod: 30e9 },
            Labels: {
                'deploy.userId': userId, 'deploy.role': 'database', 'deploy.dbName': name, 'deploy.dbEngine': engine,
                ...limits.labels,
            },
            HostConfig: {
                // Solo su red privada: ni deploys_internal_network ni puertos publicados en el host
                NetworkMode: spaceNetName(userId),
                RestartPolicy: { Name: 'unless-stopped' },
                Mounts: [{ Type: 'volume', Source: volume, Target: engine === 'postgres' ? '/var/lib/postgresql/data' : '/var/lib/mysql' }],
                ...limits.host,
            },
            NetworkingConfig: { EndpointsConfig: { [spaceNetName(userId)]: { Aliases: [`db-${name}`] } } },
        });
        await c.start();
    } catch (e) {
        // Nada a medias: sin contenedor no queda ni el volumen ni el registro
        const rollback = readSpaceDbs();
        if (rollback[userId]) { delete rollback[userId][name]; writeSpaceDbs(rollback); }
        try { await docker.getContainer(cname).remove({ force: true }); } catch { /* no llegó a crearse */ }
        try { await docker.getVolume(volume).remove(); } catch { /* no llegó a crearse */ }
        console.warn(`[Spaces] No se pudo crear la base ${cname}: ${e.message}`);
        throw httpError(500, 'No se pudo crear la base de datos. Intenta de nuevo o avísale al administrador.');
    }
    console.log(`[Spaces] ${userId}: base ${engine} "${name}" creada (${memoryMb} MB)`);
    const fresh = await docker.listContainers({ all: true });
    res.status(201).json({ database: await spaceDbView(userId, name, all[userId][name], fresh) });
}));

app.get('/space/databases/:name/credentials', ...spaceApi, spaceHandler(async (req, res) => {
    const { name, meta, cname } = getOwnDb(req);
    const spec = SPACE_DB_ENGINES[meta.engine];
    const password = dbPassword(meta);
    res.set('Cache-Control', 'no-store');
    res.json({
        host: cname, alias: `db-${name}`, port: spec.port, user: meta.user, password, database: meta.dbName,
        url: `${spec.scheme}://${meta.user}:${encodeURIComponent(password)}@${cname}:${spec.port}/${meta.dbName}`,
    });
}));

const spaceDbAction = (action) => spaceHandler(async (req, res) => {
    const { cname } = getOwnDb(req);
    const { c, info } = await assertCanManage(req, cname, { kind: 'database' });
    if (action !== 'stop') notSuspended(req);
    if (action === 'start' && info.State?.Running) return res.json({ ok: true });
    if (action === 'stop' && !info.State?.Running) return res.json({ ok: true });
    await (action === 'stop' ? c.stop({ t: 30 }) : c[action]());   // 30 s: que cierre limpio
    res.json({ ok: true });
});
for (const action of ['start', 'stop', 'restart']) app.post(`/space/databases/:name/${action}`, ...spaceApi, spaceDbAction(action));

// Respaldo: el volcado va primero a un archivo temporal (máx. 90 s) y luego se descarga como .sql.gz
app.get('/space/databases/:name/backup', ...spaceApi, spaceHandler(async (req, res) => {
    const { name, meta, cname } = getOwnDb(req);
    const { info } = await assertCanManage(req, cname, { kind: 'database' });
    if (!info.State?.Running) throw httpError(409, 'La base está detenida: iníciala para respaldarla');
    const tmp = path.join(SPACE_TMP_DIR, `${crypto.randomUUID()}.sql.gz`);
    const pass = dbPassword(meta);
    const gzip = zlib.createGzip();
    const file = fs.createWriteStream(tmp);
    gzip.pipe(file);
    try {
        const cmd = meta.engine === 'postgres'
            ? ['pg_dump', '-U', 'app', '-d', meta.dbName, '--no-owner']
            : ['mariadb-dump', '-uapp', '--single-transaction', '--routines', '--triggers', meta.dbName];
        const r = await execIn(cname, cmd, { env: meta.engine === 'postgres' ? [`PGPASSWORD=${pass}`] : [`MYSQL_PWD=${pass}`], timeoutMs: SPACE_BACKUP_TIMEOUT_MS, stdout: gzip });
        gzip.end();
        await new Promise((resolve, reject) => { file.on('finish', resolve); file.on('error', reject); });
        if (r.code !== 0) throw httpError(500, 'El respaldo falló dentro de la base. Revisa sus logs.');
    } catch (e) {
        gzip.destroy(); file.destroy();
        await fs.promises.rm(tmp, { force: true });
        if (e.message === 'TIMEOUT') throw httpError(504, 'El respaldo tardó más de 90 segundos. La base es demasiado grande para descargarla desde el navegador; avísale al administrador.');
        throw e;
    }
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
    res.setHeader('Cache-Control', 'no-store');
    res.download(tmp, `${name}-${stamp}.sql.gz`, () => { fs.promises.rm(tmp, { force: true }).catch(() => {}); });
}));

// Vincular a una app: escribe DATABASE_URL y DB_* en sus variables y la conecta a la red privada
app.post('/space/databases/:name/link', ...spaceApi, spaceHandler(async (req, res) => {
    const { name, meta, cname } = getOwnDb(req);
    const { subdomain } = await assertCanManage(req, String(req.body?.appId || ''), { kind: 'app' });
    const spec = SPACE_DB_ENGINES[meta.engine];
    const password = dbPassword(meta);
    const values = {
        DATABASE_URL: `${spec.scheme}://${meta.user}:${encodeURIComponent(password)}@${cname}:${spec.port}/${meta.dbName}`,
        DB_HOST: cname, DB_PORT: String(spec.port), DB_USER: meta.user, DB_PASSWORD: password, DB_NAME: meta.dbName,
    };
    const current = getDeployEnv(subdomain);
    const conflicts = current.filter(v => v.key in values && v.value !== values[v.key]).map(v => v.key);
    if (conflicts.length && req.body?.overwrite !== true) {
        return res.status(409).json({ error: `La app ya tiene ${conflicts.join(', ')}. Confirma para reemplazarlas.`, conflicts });
    }
    const next = [...current.filter(v => !(v.key in values)), ...Object.entries(values).map(([key, value]) => ({ key, value }))];
    setDeployEnv(subdomain, String(req.space.userId), next);
    // Los contenedores actuales de la app entran a la red privada ya (los nuevos, en cada deploy)
    const containers = await docker.listContainers({ all: true });
    const appContainers = userDeploys(req.space.userId, containers).find(d => d.subdomain === subdomain)?.containers || [];
    for (const c of appContainers.filter(c => (c.Labels['deploy.role'] || 'app') !== 'frontend')) await attachToSpaceNetwork(req.space.userId, c.Id);
    console.log(`[Spaces] ${req.space.userId}: base "${name}" vinculada a ${subdomain} (${Object.keys(values).join(', ')})`);
    res.json({ ok: true, subdomain, keys: Object.keys(values), needsRedeploy: true });
}));

// Borrar: la UI pide escribir el nombre; aquí también (?confirm=<nombre>)
app.delete('/space/databases/:name', ...spaceApi, spaceHandler(async (req, res) => {
    const { name, cname, meta } = getOwnDb(req);
    if (req.query.confirm !== name) throw httpError(400, 'Escribe el nombre de la base para confirmar');
    try { await docker.getContainer(cname).remove({ force: true }); } catch { /* ya no existía */ }
    try { await docker.getVolume(meta.volume).remove(); } catch (e) { console.warn(`[Spaces] volumen ${meta.volume}: ${e.message}`); }
    const all = readSpaceDbs();
    if (all[req.space.userId]) { delete all[req.space.userId][name]; writeSpaceDbs(all); }
    dbSizeCache.delete(cname);
    console.log(`[Spaces] ${req.space.userId}: base "${name}" borrada`);
    res.json({ ok: true });
}));

// Al purgar un espacio: bases, volúmenes, red y dominios del usuario
async function purgeSpaceExtras(userId) {
    const id = String(userId);
    const containers = await docker.listContainers({ all: true });
    for (const c of userDbContainers(id, containers)) { try { await docker.getContainer(c.Id).remove({ force: true }); } catch { /* sigue */ } }
    const dbs = userSpaceDbs(id);
    for (const meta of Object.values(dbs)) { try { await docker.getVolume(meta.volume).remove(); } catch { /* sigue */ } }
    const all = readSpaceDbs(); delete all[id]; writeSpaceDbs(all);
    try { await docker.getNetwork(spaceNetName(id)).remove(); } catch { /* no existía */ }
    const domains = readCustomDomains();
    let removedDomains = 0;
    for (const [d, v] of Object.entries(domains)) if (v.userId === id) { delete domains[d]; removedDomains++; }
    writeCustomDomains(domains);
    return { databases: Object.keys(dbs).length, domains: removedDomains };
}

app.listen(4000, () => {
    console.log("StarDest en puerto 4000");
    // Una sola vez: las variables que vivían en la etiqueta deploy.userEnv pasan al almacén cifrado
    migrateEnvLabels().catch(e => console.warn('[Env] No se pudo migrar desde etiquetas:', e.message));
});