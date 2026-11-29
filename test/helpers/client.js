import {IncomingMessage, ServerResponse} from 'node:http';
import {Socket} from 'node:net';
export const client = app => (path, key, method='GET', body, headers={}) => new Promise((resolve, reject) => {
  const req = new IncomingMessage(new Socket()); req.url = path; req.method = method;
  req.headers = {authorization:'Bearer ' + key, ...headers}; req.body = body;
  Object.defineProperty(req.socket, 'remoteAddress', {value:'127.0.0.1'});
  const res = new ServerResponse(req);
  const chunks = [];
  res.write = function(data, encoding, callback) { chunks.push(Buffer.from(data)); if (typeof encoding === 'function') encoding(); else callback?.(); return true; };
  res.end = function(data) { if (data) chunks.push(Buffer.from(data)); const text = Buffer.concat(chunks).toString(); let body; try { body = JSON.parse(text); } catch { body = text; } const headers = res.getHeaders(); if (headers['set-cookie'] && !Array.isArray(headers['set-cookie'])) headers['set-cookie'] = [headers['set-cookie']]; resolve({status:res.statusCode, body, headers}); return this; };
  app.handle(req, res, reject);
});
