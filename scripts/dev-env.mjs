// Only the explicit development command allows the local Vite UI origin.
process.env.OMNIS_ALLOWED_ORIGINS ??= 'http://127.0.0.1:4319,http://localhost:4319'
