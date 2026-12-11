A proof-of-concept for a help desk for Honda. It uses an AI, which you can ask questions about cars or book an appointment.

Upon request, and if available, the AI will switch to a human. The script will be able to check if there are any online and will connect the least busy one.

Remember, this is a prototype, and may not have everything you are looking for. Ensure to look over the code after reading this if you want to implement this project.

# Dependencies

- **Node.js** (v18 or newer) installed server-side. Self-explanatory, just the environment it runs in.
- **Google Gemini API Key** for the AI. If you want to use any other third-party API, replace the respective functions in `backend/server.mjs` with the correct code.
- **PM2** to keep it running in the background. I mean, you wouldn't want to run `node backend/server.mjs` every 5 minutes, yes?

That's it. Wow, basically zero non-system dependencies?! Crazy, right?

# Installation

First, fork my repository after you have installed (or already have) the prerequisites.

```bash
git clone https://github.com/HoujenHuang/honda-stem-solution.git
cd backend
```

Create an `.env` file (`nano .env`) and paste this configuration in (with necessary edits):

```env
PORT=8080
GEMINI_KEY=YOUR_API_KEY
ADMINS_JSON={"your_name": {"password": "a_very_strong_password","displayName": "Your Name (Good Looking Edition)"}}
```

Save and exit.

Run PM2 so it runs in the background.

```bash
pm2 start backend/server.mjs --name "honda"
pm2 status honda
pm2 save
```

Lastly, put `frontend/` in whatever website you are using. It can be run in an HTML code editor or file, so you can use that to test if it is connecting properly.

Remember to replace `const GATEWAY` (the first line in the JS files for admin and user) with a proper backend URL and `function resolveApiBase()` in so that it goes to the correct path (currently goes to `/honda`).
