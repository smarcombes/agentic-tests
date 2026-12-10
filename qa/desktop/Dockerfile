FROM mcr.microsoft.com/playwright:v1.65.1-noble
RUN apt-get update && apt-get install -y --no-install-recommends xdotool xauth xvfb x11-utils procps && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/judge
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && mkdir -p /home/pwuser /suite && chown pwuser:pwuser /home/pwuser /suite
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
COPY qa/desktop/start.sh /usr/local/bin/judge-isolated
ENTRYPOINT ["/usr/local/bin/judge-isolated"]
