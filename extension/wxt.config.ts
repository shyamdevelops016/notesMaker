import { defineConfig } from 'wxt';

// See https://wxt.dev/api/reference/wxt/interfaces/inlineconfig.html
export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifest: {
    name: 'Notes-Maker',
    action: {},
    key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwzBSwe9jicM7DAcHXVYwlAK0bdAQGOYfrJyHVkFrQsdkP+Zm545zVL4BMn/U+VY1zFTu2070gAVrxJu8ntwyFtKFxK1z0V4Hn7LQIXpCeJ0gYVTngWwN7Z2cjo5whUNHRSf0c4krnLH+FNOYKqqo0WHmlbVu+ts3NyYJ2sWY1iMP7Q1j4jzgL5yvewGIBpDx0vyYSjc+yk1+2KJLg99fHogx0ULjyjNKQufbxOosyDtnQXl3CuA0b5+bUjwk1nE4o1oBD2DHSTp+AGFpiGhtare3eikl0uFLoGkQgKmYaZx4MkL4pJhysnB8MfkwGlxUqHO0WcIdfJ5YGUIEs++wrQIDAQAB',
    permissions: ['identity',
                  'storage',
                  'unlimitedStorage',
                  'activeTab',
                  'scripting',
                  'contextMenus',
                  'sidePanel',
                  'offscreen',
                  'tabCapture',
                  'alarms',],
    host_permissions: [
      'https://www.googleapis.com/*',
      'https://docs.googleapis.com/*',
      'https://generativelanguage.googleapis.com/*',
      'https://api.groq.com/*',
    ],
    optional_host_permissions: ['https://*/*', 'http://*/*'],
    oauth2: {
      client_id: '1006619814348-c58u86mjilkdaj3d6jmnnk4blg3gp0cl.apps.googleusercontent.com',
      scopes: [
        'https://www.googleapis.com/auth/drive.file',
        'https://www.googleapis.com/auth/drive.appdata',
      ],
    },
  },
});
