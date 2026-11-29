// This command formerly deleted an arbitrary E2E_DB_PATH, including a real SQLite database.
// Do not keep a compatibility mode that could repeat the loss. The test runner now creates
// and removes its own fresh temporary directory instead.
console.error('Database reset is disabled. Run npm run test:e2e to use a fresh disposable database.');
process.exitCode = 1;
