module.exports = {
  apps: [
    {
      name: 'blog-twikoo',
      cwd: '/www/wwwroot/blog-services/twikoo',
      script: './node_modules/.bin/tkserver',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_memory_restart: '256M',
      env: {
        NODE_ENV: 'production',
        TWIKOO_PORT: '8080',
        TWIKOO_DATA: '/www/wwwroot/blog-services/twikoo/data',
        TWIKOO_THROTTLE: '250',
      },
    },
    {
      name: 'blog-stats',
      cwd: '/www/wwwroot/blog-services/stats',
      script: './server.mjs',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_memory_restart: '128M',
      env: {
        NODE_ENV: 'production',
        STATS_HOST: '127.0.0.1',
        STATS_PORT: '8081',
        STATS_DATA_FILE: '/www/wwwroot/blog-services/stats/data/stats.json',
        STATS_BASE_SITE_UV: '15824',
        STATS_BASE_SITE_PV: '23305',
      },
    },
    {
      name: 'blog-mail-reply',
      cwd: '/www/wwwroot/blog-services/mail-reply',
      script: './index.mjs',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_memory_restart: '128M',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
