module.exports = {
  apps: [
    {
      name: "discord-join-requests",
      script: "dist/index.mjs",
      node_args: "--env-file-if-exists=.env",
      watch: false,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 5000,
    },
  ],
};
