// Firefox/LibreWolf entry point for the Familiar background page.
//
// The shim must run before background.js is evaluated, so it is imported
// first: ES module imports are evaluated in order. background.js itself is the
// unchanged Chromium file.

import "./fireshim.js";
import "./background.js";
