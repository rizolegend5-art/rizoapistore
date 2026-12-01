'use strict';
// Local / Katabump / VPS runner:  node start.js   (Vercel uses api/index.js instead)
const PORT = process.env.PORT || process.env.SERVER_PORT || 3000;
require('http').createServer(require('./lib/handler')).listen(PORT, () => console.log(`RIZO API STORE running on port ${PORT}`));
