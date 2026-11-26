import zlib from 'node:zlib';

const MIN_COMPRESS_BYTES = 1024; // Only compress responses >= 1 KB

const COMPRESSIBLE_TYPES = /^(text\/|application\/(json|javascript|xml|x-javascript)|image\/svg\+xml)/i;

/**
 * Lightweight Brotli + Gzip response compression middleware using Node's built-in zlib.
 * Prefers Brotli ('br') when supported by the client's Accept-Encoding header, falling back to 'gzip'.
 */
export function brotliCompression() {
  return (req, res, next) => {
    if (req.method === 'HEAD') {
      return next();
    }

    const acceptEncoding = String(req.headers['accept-encoding'] || '').toLowerCase();
    const supportsBrotli = /\bbr\b/.test(acceptEncoding);
    const supportsGzip = /\bgzip\b/.test(acceptEncoding);

    res.setHeader('Vary', 'Accept-Encoding');

    if (!supportsBrotli && !supportsGzip) {
      return next();
    }

    const originalSend = res.send.bind(res);

    res.send = (body) => {
      // Skip if headers already sent, already encoded, or status has no body
      if (
        res.headersSent ||
        res.getHeader('Content-Encoding') ||
        res.statusCode === 204 ||
        res.statusCode === 304 ||
        body === undefined ||
        body === null
      ) {
        return originalSend(body);
      }

      // Normalize body to Buffer
      let buffer;
      if (Buffer.isBuffer(body)) {
        buffer = body;
      } else if (typeof body === 'string') {
        buffer = Buffer.from(body, 'utf8');
      } else if (typeof body === 'object') {
        if (!res.getHeader('Content-Type')) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
        }
        buffer = Buffer.from(JSON.stringify(body), 'utf8');
      } else {
        return originalSend(body);
      }

      const contentType = String(res.getHeader('Content-Type') || '');
      if (contentType && !COMPRESSIBLE_TYPES.test(contentType)) {
        return originalSend(body);
      }

      if (buffer.length < MIN_COMPRESS_BYTES) {
        return originalSend(body);
      }

      if (supportsBrotli) {
        zlib.brotliCompress(
          buffer,
          {
            params: {
              [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
            },
          },
          (err, compressed) => {
            if (err || !compressed || compressed.length >= buffer.length) {
              return originalSend(body);
            }
            res.setHeader('Content-Encoding', 'br');
            res.setHeader('Content-Length', String(compressed.length));
            return originalSend(compressed);
          }
        );
        return res;
      }

      if (supportsGzip) {
        zlib.gzip(buffer, { level: 6 }, (err, compressed) => {
          if (err || !compressed || compressed.length >= buffer.length) {
            return originalSend(body);
          }
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Content-Length', String(compressed.length));
          return originalSend(compressed);
        });
        return res;
      }

      return originalSend(body);
    };

    next();
  };
}

export default brotliCompression;
