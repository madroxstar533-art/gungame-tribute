'use strict';

const { app, BrowserWindow, Menu, shell, dialog } = require('electron');
const path = require('node:path');

const GAME_URL = process.env.GUNGAME_WEB_URL || 'https://gungame-tribute.ethiodeploy.app';
const GAME_ORIGIN = new URL(GAME_URL).origin;
let mainWindow;
let quitting = false;

app.setName('Gungame Tribute');
app.setPath('userData', path.join(app.getPath('appData'), 'Gungame Tribute'));

function isSafeGameUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.origin === GAME_ORIGIN;
  } catch {
    return false;
  }
}

async function openExternal(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      await shell.openExternal(parsed.toString());
    }
  } catch (error) {
    console.error('Could not open external link:', error);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    show: false,
    backgroundColor: '#091426',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false
    }
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isSafeGameUrl(url)) {
      event.preventDefault();
      void openExternal(url);
    }
  });
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('Game renderer stopped:', details);
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  mainWindow.loadURL(GAME_URL).catch(async (error) => {
    console.error('Could not load the online game:', error);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const choice = await dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'Gungame Tribute is offline',
      message: 'Could not connect to the online game server.',
      detail: 'Check your internet connection and try again. Your saved Windows app data has not been deleted.',
      buttons: ['Retry', 'Close'],
      defaultId: 0,
      cancelId: 1
    });
    if (choice.response === 0 && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadURL(GAME_URL).catch((retryError) => console.error(retryError));
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.close();
    }
  });
}

const template = [
  {
    label: 'Game',
    submenu: [
      { label: 'Reload game', accelerator: 'Ctrl+R', click: () => mainWindow?.webContents.reload() },
      { label: 'Force reload', accelerator: 'Ctrl+Shift+R', click: () => mainWindow?.webContents.reloadIgnoringCache() },
      { type: 'separator' },
      { role: 'quit' }
    ]
  },
  {
    label: 'Help',
    submenu: [
      { label: 'Open website', click: () => void openExternal(GAME_URL) },
      { label: 'About Gungame Tribute', click: () => dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'About Gungame Tribute',
        message: 'Gungame Tribute for Windows',
        detail: 'Online multiplayer edition. Sign in with your existing game account.'
      }) }
    ]
  }
];

app.whenReady().then(() => {
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || quitting) app.quit();
});
