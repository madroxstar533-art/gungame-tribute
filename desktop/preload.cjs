'use strict';

// Intentionally expose no Node.js or filesystem APIs to the game page.
// Chromium's persistent profile stores localStorage and other browser data
// inside the app's Windows userData directory.
const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('gungameDesktop', Object.freeze({
  isDesktopApp: true,
  platform: process.platform
}));
