// Report the disposable app's OS-selected port without changing its startup.
const http = require('node:http');
const listen = http.Server.prototype.listen;
let reported = false;
// Only the application server: internal loopback servers start after it.
http.Server.prototype.listen = function (...args) {
    if (!reported) {
        reported = true;
        this.once('listening', () => process.send({ port: this.address().port }));
    }
    return listen.apply(this, args);
};

require('../../server/index');
