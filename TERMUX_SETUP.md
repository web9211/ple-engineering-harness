# Termux setup (Android)

This guide keeps the working project under Termux's private home directory. The Android shared-storage folder is used only as a temporary place to pick up the ZIP if the browser saves it there.

## 1. Install the phone-side tools

Open Termux and run:

```bash
pkg update && pkg upgrade -y
pkg install nodejs-lts git unzip -y
node --version
npm --version
```

The project requires Node.js 22 or newer.

## 2. Copy the ZIP into Termux home

If the ZIP is in Android's Downloads folder, run this once:

```bash
termux-setup-storage
cp ~/storage/downloads/ple-engineering-harness.zip "$HOME/"
```

Allow storage access when Android asks. This does not make the project live in shared storage; it only copies the archive into Termux home.

## 3. Extract into private Termux home

```bash
mkdir -p "$HOME/projects"
unzip -o "$HOME/ple-engineering-harness.zip" -d "$HOME/projects"
cd "$HOME/projects/ple-engineering-harness"
pwd
```

`pwd` should print a path under `/data/data/com.termux/files/home/projects/`.

## 4. Install and validate the project

```bash
npm install
npm run check
npm test
npm run test:smoke
```

Create your local environment file only when you are ready to test a model:

```bash
cp .env.example .env
nano .env
```

Put provider keys only in `.env`. Never put keys into source files, `submission.yaml`, or a committed ZIP/repository. The `.gitignore` already excludes `.env`.

## 5. Important distinction: phone development vs PLE benchmark execution

Termux is suitable for editing the Node.js harness, running its unit tests, and managing Git. It is **not** the official PLE evaluation environment. The PLE kit and public-task exporter require a supported Linux environment with a local Docker daemon, `uv`, Harbor, the gated dev-task dataset, and sufficient disk/CPU/RAM. The current PLE kit explicitly says a remote `DOCKER_HOST` is not supported. Do not assume that `npm test` or the smoke test generated benchmark `artifacts/`.

The official 29-task run and artifact export must be performed from the root of a separate clone of `google-research/ple`, using its current instructions. See `README.md` in this project for the commands and official references.
