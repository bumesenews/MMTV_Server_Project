'use strict';

const fs = require('fs');
const path = require('path');
const winston = require('winston');
const { PROJECT_ROOT } = require('./config');

const logsDir = path.join(PROJECT_ROOT, 'logs');
if (!fs.existsSync(logsDir)) {
  fs.mkdirSync(logsDir, { recursive: true });
}

const logger = winston.createLogger({
  level: process.env.NEWS_LOG_LEVEL || process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.errors({ stack: true }),
    winston.format.printf(({ timestamp, level, message, stack, ...meta }) => {
      const safeMeta = { ...meta };
      delete safeMeta.authorization;
      delete safeMeta.apiKey;
      delete safeMeta.OPENAI_API_KEY;
      delete safeMeta.TELEGRAM_BOT_TOKEN;
      delete safeMeta.NEWS_TELEGRAM_BOT_TOKEN;
      delete safeMeta.NEWS_GITHUB_TOKEN;
      delete safeMeta.token;
      delete safeMeta.githubToken;
      delete safeMeta.telegramBotToken;
      const metaStr = Object.keys(safeMeta).length ? ` ${JSON.stringify(safeMeta)}` : '';
      const base = `[${timestamp}] ${level.toUpperCase()}: ${message}${metaStr}`;
      return stack ? `${base}\n${stack}` : base;
    })
  ),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({
      filename: path.join(logsDir, 'football-news-error.log'),
      level: 'error',
      maxsize: 2 * 1024 * 1024,
      maxFiles: 3,
    }),
    new winston.transports.File({
      filename: path.join(logsDir, 'football-news.log'),
      maxsize: 4 * 1024 * 1024,
      maxFiles: 4,
    }),
  ],
});

module.exports = { logger };
