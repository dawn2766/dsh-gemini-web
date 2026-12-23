Connect a compatible Gemini website to DeepSeek Harness as the native `Gemini-Web` provider. DSH contacts the configured site directly with no extra gateway.

### Get started

In DSH 0.4 (starting at `0.4.0-alpha.1`), install `@dawn2766/dsh-gemini-web@2.9.1` from **Plugins**. Upgrading from 2.9.0 keeps your settings. For a new account, open **Plugins → Gemini-Web**, enter the site origin, user name and password, then choose **Save and connect**. Select `gemini-auto`, `gemini-helium` or `gemini-neon` in chat. Helium and Neon offer low, medium and high thinking levels.

### Conversations and files

- Stream answers and available thinking step titles, use tools, and attach images, PDFs, audio and video. Generated media goes into `gemini-media/` in the workspace.
- Switch models mid-conversation. On takeover the plugin replays the history DSH retained. Long conversations may require additional summary requests. Matching follow-ups send only new input.
- The default context window is 400,000 tokens with 128,000 reserved for output. DSH may lower the output limit for long inputs and attempt compaction and a retry if the reply is cut short. The site supplies no exact count. The plugin stops answer and tool text locally at an estimated four UTF-8 bytes per token.

### Data and account

Choose a site you trust. Its web protocol, availability and quotas govern this connection. The site receives login details, prompts, selected history and attachments, including material previously handled by other models. DSH keeps the account and login snapshot in this machine’s credential store. Enter the password again after changing the scheme, host or port.

DSH 0.4 prefers DeepSeek Flash for automatic titles, timeline reports and model translation. These tasks may send content to another provider and incur charges. To follow the chat model instead, set the relevant tasks to `primary` in **Plugins**.
