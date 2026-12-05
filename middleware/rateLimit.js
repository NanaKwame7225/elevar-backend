const buckets = new Map();

function createRateLimiter({ windowMs, max, message, keyGenerator }) {
  return (req, res, next) => {
    const key = String(typeof keyGenerator === 'function' ? keyGenerator(req) : (req.ip || req.socket.remoteAddress || 'unknown'));
    const now = Date.now();
    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
      return res.status(429).json({ error: message });
    }
    // Bound memory use and remove expired buckets periodically during traffic.
    if (buckets.size > 5000) {
      for (const [bucketKey, bucket] of buckets) {
        if (bucket.resetAt <= now) buckets.delete(bucketKey);
      }
    }
    next();
  };
}

module.exports = { createRateLimiter };
