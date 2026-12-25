// Preloaded ONLY by the disposable server child. Do not accept public
// connections, extra listeners, real provider traffic or ambient service URLs.
const net = require('node:net');
const host = '127.0.0.1';
const database = new URL(process.env.DATABASE_URL);
if (database.hostname !== host || process.env.NODE_ENV !== 'test') throw Error('Not an isolated rehearsal');
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (Number(args[0]) !== Number(process.env.PORT) || args[1] !== '0.0.0.0') {
    throw Error('Unexpected listener in rehearsal');
  }
  args[1] = host;
  return listen.apply(this, args);
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const options = typeof first === 'object' ? first : { port: first, host: second };
  if (options.host !== host || Number(options.port) !== Number(database.port)) {
    throw Error('Only the temporary database is reachable during rehearsal');
  }
  return connect.apply(this, args);
};
