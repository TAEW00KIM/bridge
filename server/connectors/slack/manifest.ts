/** Pasted into "Create an app from a manifest". Nothing here needs a public address. */
export const SLACK_MANIFEST = {
  _metadata: { major_version: 1 },
  display_information: { name: "Bridge", description: "Talk to a Bridge bot on your own computer" },
  features: {
    app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
    bot_user: { display_name: "Bridge", always_online: false },
  },
  oauth_config: {
    scopes: {
      // chat:write answers and buttons, im:history messages to the bot, im:write the DM channel of an allowed
      // person after being offline, reactions:write the "received" mark.
      bot: ["chat:write", "im:history", "im:write", "reactions:write"],
    },
  },
  settings: {
    event_subscriptions: { bot_events: ["message.im"] },
    interactivity: { is_enabled: true },
    org_deploy_enabled: false,
    socket_mode_enabled: true,
    token_rotation_enabled: false,
  },
};
