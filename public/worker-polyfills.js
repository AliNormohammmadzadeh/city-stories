// Loaded into MapLibre's web workers on old Android WebViews (Chrome < 98),
// which lack these. Modern browsers never load this file.
if (!Object.hasOwn) Object.hasOwn = function (o, k) { return Object.prototype.hasOwnProperty.call(o, k); };
if (!Array.prototype.at) Array.prototype.at = function (i) { var n = Math.trunc(i) || 0; return this[n < 0 ? this.length + n : n]; };
if (!Array.prototype.findLast) Array.prototype.findLast = function (f) { for (var i = this.length - 1; i >= 0; i--) if (f(this[i], i, this)) return this[i]; };
if (!Array.prototype.findLastIndex) Array.prototype.findLastIndex = function (f) { for (var i = this.length - 1; i >= 0; i--) if (f(this[i], i, this)) return i; return -1; };
if (typeof structuredClone === 'undefined') self.structuredClone = function (v) { return v === undefined ? v : JSON.parse(JSON.stringify(v)); };
