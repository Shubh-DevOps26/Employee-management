require('dotenv').config();

// ---------------------------------------------------------------------------
// ENV SANITIZE + STARTUP CHECKS (NEW)
// ---------------------------------------------------------------------------
// Fixes common .env mistakes: quotes, extra spaces, and the Windows CMD
// "set AWS_BEARER_TOKEN_BEDROCK=" prefix accidentally pasted inside the value.
(function sanitizeEnv() {
  const clean = (v) => String(v || '').trim().replace(/^['"]|['"]$/g, '');

  if (process.env.AWS_BEARER_TOKEN_BEDROCK) {
    let t = clean(process.env.AWS_BEARER_TOKEN_BEDROCK);
    t = t.replace(/^set\s+AWS_BEARER_TOKEN_BEDROCK\s*=\s*/i, '');
    t = t.replace(/^AWS_BEARER_TOKEN_BEDROCK\s*=\s*/i, '');
    process.env.AWS_BEARER_TOKEN_BEDROCK = clean(t);
  }

  ['AWS_BEDROCK_MODEL_ID', 'AWS_BEDROCK_REGION', 'AWS_REGION', 'DB_HOST', 'DB_USER', 'DB_NAME']
    .forEach((k) => { if (process.env[k]) process.env[k] = clean(process.env[k]); });

  const warn = (msg) => console.warn('[env] WARNING: ' + msg);
  const ok = (msg) => console.log('[env] ' + msg);

  // Bedrock checks (values are never printed)
  const hasToken = !!process.env.AWS_BEARER_TOKEN_BEDROCK;
  const modelId = process.env.AWS_BEDROCK_MODEL_ID || '';
  if (hasToken || modelId) {
    if (!hasToken) warn('AWS_BEARER_TOKEN_BEDROCK is empty - Bedrock AI Copilot will not work.');
    else if (!process.env.AWS_BEARER_TOKEN_BEDROCK.startsWith('ABSK')) {
      warn('AWS_BEARER_TOKEN_BEDROCK does not start with "ABSK" - token looks invalid.');
    } else ok('Bedrock token found.');

    if (!modelId) warn('AWS_BEDROCK_MODEL_ID is empty.');
    else if (/^gemini/i.test(modelId)) {
      warn('AWS_BEDROCK_MODEL_ID "' + modelId + '" is a Gemini model - Bedrock does not host it. Use a Bedrock model/inference-profile ID from the console.');
    } else ok('Bedrock model: ' + modelId + ' (' + (process.env.AWS_BEDROCK_REGION || 'region not set') + ')');
  }

  // Optional services (informational only - local MySQL/storage fallbacks work out of the box)
  const s3Any = !!(process.env.AWS_BUCKET_NAME || process.env.AWS_ACCESS_KEY_ID || process.env.AWS_SECRET_ACCESS_KEY);
  const s3All = !!(process.env.AWS_BUCKET_NAME && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);
  if (s3Any && !s3All) {
    warn('S3 settings partially filled - falling back to local public/uploads/documents/.');
  }
  const providers = [];
  if (process.env.GEMINI_API_KEY) providers.push('Gemini');
  if (process.env.GROQ_API_KEY) providers.push('Groq');
  if (process.env.OPENAI_API_KEY) providers.push('OpenAI');
  if (hasToken) providers.push('Bedrock');
  providers.push('WorkPulse Free AI');
  ok('AI providers active: ' + providers.join(', '));
})();

const express = require('express');
const path = require('path');
const zlib = require('zlib');

const { initDatabase } = require('./config/db');
const { authenticateUser, requirePageAuth } = require('./utils/auth');
const authRoutes = require('./routes/auth');
const portalRoutes = require('./routes/portal');
const employeeRoutes = require('./routes/employees');
const attendanceRoutes = require('./routes/attendance');
const leaveRoutes = require('./routes/leaves');
const payrollRoutes = require('./routes/payroll');
const engageRoutes = require('./routes/engage');
const saasRoutes = require('./routes/saas');
const operationsRoutes = require('./routes/operations');
const hrsuiteRoutes = require('./routes/hrsuite');
const aiRoutes = require('./routes/ai');
const lettersRoutes = require('./routes/letters');
const careersRoutes = require('./routes/careers');
const notificationRoutes = require('./routes/notifications');

const app = express();
const PORT = process.env.PORT || 3000;

app.disable('x-powered-by');

// Lightweight zero-dependency gzip compression for HTML, CSS, JS, JSON, and SVG payloads
const COMPRESSIBLE_RE = /text\/|application\/(?:json|javascript|xml)|image\/svg\+xml/i;
app.use((req, res, next) => {
  const accept = String(req.headers['accept-encoding'] || '');
  if (!accept.includes('gzip') || req.method === 'HEAD') return next();

  const origSend = res.send.bind(res);
  const origJson = res.json.bind(res);
  const origSendFile = res.sendFile.bind(res);

  function sendCompressed(body, isJson) {
    if (res.headersSent) return origSend(body);
    if (isJson) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const buf = Buffer.isBuffer(body)
      ? body
      : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const ctype = String(res.getHeader('Content-Type') || (typeof body === 'string' && body.trimStart().startsWith('<') ? 'text/html; charset=utf-8' : ''));
    if (buf.length < 1024 || (ctype && !COMPRESSIBLE_RE.test(ctype))) {
      return origSend(buf);
    }
    zlib.gzip(buf, { level: zlib.constants.Z_BEST_SPEED }, (err, gz) => {
      if (err || gz.length >= buf.length) return origSend(buf);
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.removeHeader('Content-Length');
      res.end(gz);
    });
  }

  res.json = (data) => sendCompressed(data, true);
  res.send = (body) => {
    if (body == null || typeof body === 'number') return origSend(body);
    if (typeof body === 'object' && !Buffer.isBuffer(body)) return sendCompressed(body, true);
    return sendCompressed(body, false);
  };
  res.sendFile = (filePath, options, fn) => {
    const ext = path.extname(String(filePath)).toLowerCase();
    if (['.html', '.htm', '.js', '.css', '.svg', '.json'].includes(ext)) {
      res.setHeader('Cache-Control', ext === '.html' ? 'no-cache, must-revalidate' : 'public, max-age=86400');
      const fs = require('fs');
      fs.readFile(filePath, (err, data) => {
        if (err) return origSendFile(filePath, options, fn);
        res.type(ext);
        if (data.length < 1024) return res.end(data);
        zlib.gzip(data, { level: zlib.constants.Z_BEST_SPEED }, (zErr, gz) => {
          if (zErr || gz.length >= data.length) return res.end(data);
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          res.end(gz);
        });
      });
      return;
    }
    return origSendFile(filePath, options, fn);
  };
  next();
});

// Support photo upload payload (base64)
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Static files with smart caching so images/JS/CSS load fast on repeat navigation
app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  etag: true,
  lastModified: true,
  maxAge: '7d',
  setHeaders(res, filePath) {
    if (/\.(?:js|css)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
    } else if (/\.(?:jpg|jpeg|png|webp|gif|svg|ico|woff2?)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    }
  }
}));

// Health check (NEW) - no auth, never exposes secret values
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.round(process.uptime()),
    time: new Date().toISOString(),
    ai: {
      bedrock: !!process.env.AWS_BEARER_TOKEN_BEDROCK,
      bedrockModel: process.env.AWS_BEDROCK_MODEL_ID || null,
      gemini: !!process.env.GEMINI_API_KEY,
      groq: !!process.env.GROQ_API_KEY,
      openai: !!process.env.OPENAI_API_KEY
    },
    s3: !!(process.env.AWS_BUCKET_NAME && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY)
  });
});

// Global Authentication Middleware (Attaches req.user if token is present in cookie/header)
app.use(authenticateUser);

// API Endpoints
app.use('/api/auth', authRoutes);
app.use('/api/portal', portalRoutes);
app.use('/api/employees', employeeRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/leaves', leaveRoutes);
app.use('/api/payroll', payrollRoutes);
app.use('/api/engage', engageRoutes);
app.use('/api/saas', saasRoutes);
app.use('/api/ops', operationsRoutes);
app.use('/api/hr', hrsuiteRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/letters', lettersRoutes);
app.use('/api/careers', careersRoutes);
app.use('/api/notifications', notificationRoutes);

// Auth Pages (Dedicated Sign In & Company Registration Views)
app.get('/login', (req, res) => {
  const forceAuthForm = req.query.mode === 'register' || !!req.query.company || req.query.switch === '1';
  if (req.user && !forceAuthForm) {
    if (req.user.role === 'super_admin') return res.redirect('/saas-admin');
    return res.redirect(req.user.role === 'employee' ? '/portal' : '/dashboard');
  }
  res.sendFile(path.join(__dirname, 'views', 'login.html'));
});

app.get('/register', (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'login.html'));
});

app.get('/logout', (req, res) => {
  res.clearCookie('auth_token', { path: '/' });
  res.redirect('/login');
});

// Platform Super Admin SaaS Console
app.get('/saas-admin', requirePageAuth(['super_admin']), (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'saas-admin.html'));
});

// Employee Self-Service (ESS) Portal
app.get('/portal', requirePageAuth(['employee', 'admin', 'hr', 'super_admin']), (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'portal.html'));
});

// Unified Team Hub (Celebrations, Employee Recognition, Internal Chat, Meeting Scheduler)
app.get('/engage', requirePageAuth(['employee', 'admin', 'hr', 'super_admin']), (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'engage.html'));
});

// Workforce Operations Suite (Tasks, Performance Reviews, Shifts, Expenses, Assets, Salary Advances)
app.get('/operations', requirePageAuth(['employee', 'admin', 'hr', 'super_admin']), (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'operations.html'));
});

// HR Lifecycle & Helpdesk Hub (Recruitment ATS, Checklists, Holidays & Policies, Tickets, Audit Logs)
app.get('/hr-suite', requirePageAuth(['employee', 'admin', 'hr', 'super_admin']), (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'hr-suite.html'));
});

// Public Landing & Company Careers Pages
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'views', 'landing.html')));
app.get('/home', (req, res) => res.sendFile(path.join(__dirname, 'views', 'landing.html')));
app.get('/careers', (req, res) => res.sendFile(path.join(__dirname, 'views', 'careers.html')));
app.get('/careers/:companyCode', (req, res) => res.sendFile(path.join(__dirname, 'views', 'careers.html')));

app.get('/dashboard', requirePageAuth(['admin', 'hr', 'super_admin']), (req, res) => res.sendFile(path.join(__dirname, 'views', 'dashboard.html')));
app.get('/employees/add', requirePageAuth(['admin', 'hr', 'super_admin']), (req, res) => res.sendFile(path.join(__dirname, 'views', 'add-employee.html')));
app.get('/company-profile', requirePageAuth(['admin', 'hr', 'super_admin']), (req, res) => res.sendFile(path.join(__dirname, 'views', 'company-profile.html')));
app.get('/auth-settings', requirePageAuth(['admin', 'hr', 'super_admin']), (req, res) => res.sendFile(path.join(__dirname, 'views', 'auth-settings.html')));
app.get('/attendance', requirePageAuth(['admin', 'hr', 'super_admin']), (req, res) => res.sendFile(path.join(__dirname, 'views', 'attendance.html')));
app.get('/leaves', requirePageAuth(['admin', 'hr', 'super_admin']), (req, res) => res.sendFile(path.join(__dirname, 'views', 'leaves.html')));
app.get('/payroll', requirePageAuth(['admin', 'hr', 'super_admin']), (req, res) => res.sendFile(path.join(__dirname, 'views', 'payroll.html')));
app.get('/org-chart', requirePageAuth(['admin', 'hr', 'super_admin']), (req, res) => res.sendFile(path.join(__dirname, 'views', 'org-chart.html')));
app.get('/report', requirePageAuth(['admin', 'hr', 'super_admin']), (req, res) => res.sendFile(path.join(__dirname, 'views', 'report.html')));

app.use((req, res) => res.status(404).send('404 - Page not found'));

// Central error handler (NEW) - API errors return JSON instead of crashing/hanging
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[error]', req.method, req.originalUrl, '-', err && err.message ? err.message : err);
  if (res.headersSent) return;
  const status = err && err.status ? err.status : 500;
  if (req.originalUrl.startsWith('/api/')) {
    return res.status(status).json({ error: err && err.message ? err.message : 'Internal server error' });
  }
  res.status(status).send('Something went wrong.');
});

// Keep the process alive on stray async errors, but log them (NEW)
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason && reason.message ? reason.message : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err && err.message ? err.message : err);
});

initDatabase()
  .then(() => {
    const srv = app.listen(PORT, () => console.log(`Server running at http://localhost:${PORT}`));
    srv.on('error', (err) => {
      if (err && err.code === 'EADDRINUSE') {
        console.error(`\nPort ${PORT} is already in use. Close the existing server terminal or change PORT in .env.\n`);
      } else {
        console.error('\nServer startup error:', err.message);
      }
      process.exit(1);
    });
  })
  .catch((err) => {
    console.error('\nDatabase connection failed:', err.message);
    console.error('Check .env file (DB_USER / DB_PASSWORD) and make sure MySQL is running.\n');
    process.exit(1);
  });