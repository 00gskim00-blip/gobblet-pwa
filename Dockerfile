FROM python:3.11-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY server ./server
COPY public ./public

ENV PORT=8000
ENV GOBBLET_DB_PATH=/data/gobblet.db

RUN mkdir -p /data
EXPOSE 8000

CMD ["sh", "-c", "uvicorn server.main:app --host 0.0.0.0 --port ${PORT} --ws wsproto"]
