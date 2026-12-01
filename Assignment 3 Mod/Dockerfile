# One image, eighteen Node services.
#
# Each container runs the same image with a different SERVICE environment
# variable. The alternative — eighteen Dockerfiles — is eighteen files to keep
# in step, and the services share every dependency anyway.
#
#   docker build -t smartcampus/node .
#   docker run -e SERVICE=enrolment -e PORT=8090 smartcampus/node

FROM node:22-alpine

WORKDIR /app

# Dependencies first, so a code change does not re-run npm install.
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY functions ./functions
# The web client is served by the gateway.
COPY web ./web

# Not root. A compromised service should not be able to write to the image.
USER node

ENV NODE_ENV=production \
    HOST=0.0.0.0

# The container probe uses the same /health endpoint as the health-check
# script. /health also checks the service's database, so a service that cannot
# save anything is reported unhealthy rather than quietly accepting requests.
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# SERVICE (set per container) selects which service this process runs.
# node receives SIGTERM directly (exec form), so docker stop shuts down cleanly.
CMD ["node", "src/run.js"]
