// Loads the <script id="dose-math"> block straight out of index.html, so the
// tests run against exactly the code the app ships.
const fs = require('fs')
const path = require('path')
const vm = require('vm')

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8')
const m = html.match(/<script id="dose-math">([\s\S]*?)<\/script>/)
if (!m) throw new Error('Could not find <script id="dose-math"> in index.html')
const sandbox = { module: { exports: null } }
vm.runInNewContext(m[1], sandbox, { filename: 'index.html#dose-math' })
module.exports = sandbox.module.exports
