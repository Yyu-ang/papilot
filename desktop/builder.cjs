module.exports = {
  appId: 'ai.papilot.desktop',
  productName: 'Papilot',
  // Universe pages open templates with papilot://new?template=<id>&version=<version>.
  protocols: [{ name: 'Papilot', schemes: ['papilot'] }],
  directories: { app: '.desktop/app', output: 'release/desktop', buildResources: 'desktop/assets' },
  files: [
    '*.js', '*.mjs', '*.cjs', 'browser/*.js', '*.html', '*.css', 'git-distribution.json', 'git-defaults.config', 'git-licenses/**', 'typeless-keyboard', 'package.json',
    ...(process.platform === 'win32' ? ['windows-update.ps1'] : []),
    ...(process.platform === 'darwin' ? ['macos-update.sh'] : []),
    ...(process.platform === 'linux' ? ['linux-appimage-update.sh'] : []),
    '!node_modules{,/**/*}',
  ],
  asarUnpack: ['typeless-keyboard'],
  extraResources: [
    { from: '.desktop/server', to: 'server' },
    // electron-builder's generic file copier skips root node_modules.
    { from: '.desktop/server/node_modules', to: 'server/node_modules' },
    { from: '.desktop/runtime', to: 'runtime' },
    { from: 'desktop/assets/icon.png', to: 'desktop/assets/icon.png' },
    { from: 'desktop/assets/icon.ico', to: 'desktop/assets/icon.ico' },
    ...(process.platform === 'win32' ? [{ from: '.desktop/wsl', to: 'wsl' }] : []),
  ],
  asar: true,
  npmRebuild: false,
  artifactName: 'Papilot-${version}-${os}-${arch}.${ext}',
  mac: { category: 'public.app-category.productivity', icon: 'desktop/assets/icon.icns', target: ['dmg', 'zip'],
    // Local builds are ad hoc signed. Only opt into a certificate explicitly.
    identity: process.env.CSC_NAME || (process.env.CSC_LINK ? undefined : '-'),
  },
  dmg: {
    title: 'Papilot ${version}', background: 'desktop/assets/dmg-background.png',
    iconSize: 80, iconTextSize: 13,
    contents: [{ x: 234, y: 323, type: 'file' }, { x: 620, y: 277, type: 'link', path: '/Applications' }],
  },
  linux: { target: ['AppImage', 'deb'], executableName: 'papilot', category: 'Office',
    icon: 'desktop/assets/icon.png', maintainer: 'Cui Chen <i@cuichen.cc>', syncDesktopName: true,
    synopsis: 'A workspace for your papers',
  },
  deb: {
    fpm: ['--provides', 'papilot', require('node:path').join(__dirname, 'package-managed') + '=/opt/Papilot/resources/package-managed'],
    depends: ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0', 'libasound2', 'libgbm1', 'git'],
  },
  win: { icon: 'desktop/assets/icon.ico', target: ['nsis', 'portable'], artifactName: 'Papilot-${version}-win-${arch}.${ext}' },
  nsis: { oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true, createStartMenuShortcut: true, shortcutName: 'Papilot' },
  portable: { artifactName: 'Papilot-${version}-win-${arch}-portable.${ext}' },
};
