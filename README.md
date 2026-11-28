# iBooster Event Relay

A small backend service that accepts interview result events and delivers them exactly once to a client's Applicant Tracking System (ATS).

## Quick Start

```bash
# Install dependencies
npm install

# Start the mock ATS (runs on port 4310)
npm run mock-ats

# Start the relay service (in a separate terminal)
npm start
```

## Project Structure

```
├── challenge/          # Supplied challenge files (do not modify)
│   ├── Challenge.pdf
│   └── mock-ats.mjs
├── src/                # Application source code
│   └── server.js       # Entry point
├── package.json
└── README.md
```

## Configuration

| Variable   | Default                      | Description          |
|------------|------------------------------|----------------------|
| `PORT`     | `3000`                       | Service listen port  |
| `ATS_URL`  | `http://127.0.0.1:4310`     | Mock ATS base URL    |

## License

UNLICENSED – interview exercise.
