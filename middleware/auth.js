const jwt = require('jsonwebtoken');
const User = require('../models/User');

// New tokens are signed with JWT_CURRENT_SECRET. Existing tokens remain valid
// through the legacy JWT_SECRET (or the historical fallback) during migration.
const CURRENT_JWT_SECRET = process.env.JWT_CURRENT_SECRET || process.env.JWT_SECRET;
const LEGACY_JWT_SECRETS = [
  process.env.JWT_SECRET,
  process.env.JWT_PREVIOUS_SECRET,
  'change-this-secret-in-railway-env'
].filter(secret => secret && secret !== CURRENT_JWT_SECRET);

if (!CURRENT_JWT_SECRET) {
  throw new Error('JWT_CURRENT_SECRET (or an existing JWT_SECRET) must be configured.');
}

function verifyToken(token) {
  try { return jwt.verify(token, CURRENT_JWT_SECRET); }
  catch (primaryError) {
    for (const secret of LEGACY_JWT_SECRETS) {
      try { return jwt.verify(token, secret); } catch (_) {}
    }
    throw primaryError;
  }
}

async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'No token provided' });
    const decoded = verifyToken(token);
    const user = await User.findById(decoded.id);
    if (!user) return res.status(401).json({ error: 'User not found' });
    if (user.status !== 'approved') return res.status(403).json({ error: 'This account is not approved for access' });
    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Not authorized for this action' });
    }
    next();
  };
}

function requireApproved(req, res, next) {
  if (req.user.role === 'student' && req.user.status !== 'approved') {
    return res.status(403).json({ error: 'Account pending manager approval' });
  }
  next();
}

module.exports = { requireAuth, requireRole, requireApproved, JWT_SECRET: CURRENT_JWT_SECRET };
