# Arvio Fullstack Landing

Готовый адаптивный лендинг по макету Arvio: анимации, языки EN/GE, контактная форма и встроенный backend на Node.js без внешних зависимостей.

## Структура

```text
arvio_fullstack_site/
├── public/
│   ├── index.html
│   ├── styles.css
│   ├── main.js
│   └── assets/
│       ├── logo.svg
│       └── favicon.svg
├── data/
├── server.js
├── package.json
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

## Запуск локально

Нужен Node.js версии 18 или выше.

```bash
cd arvio_fullstack_site
cp .env.example .env
npm start
```

Открыть сайт:

```text
http://localhost:3000
```

Проверка backend:

```text
http://localhost:3000/api/health
```

## Контактная форма

Форма отправляет `POST /api/contact` и сохраняет заявки в две локальные таблицы:

```text
data/leads.jsonl
data/leads.csv
```

Экспорт заявок доступен по admin token из `.env`:

```text
http://localhost:3000/api/leads?token=change-this-admin-token
http://localhost:3000/api/leads.csv?token=change-this-admin-token
```

Перед публикацией обязательно заменить `ADMIN_TOKEN`.

## Запуск через Docker

```bash
docker compose up -d --build
```

## Пример Nginx reverse proxy

```nginx
server {
    listen 80;
    server_name your-domain.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

## Что уже сделано

- Адаптивная верстка для desktop, tablet и mobile.
- Анимированный hero-блок, бегущая строка, reveal-анимации, counters, parallax, accordion, slider партнеров.
- Переключение языка EN/GE.
- Backend без внешних библиотек: статика, API формы, rate limit, хранение заявок, экспорт JSON/CSV.
- Dockerfile и docker-compose для быстрого деплоя.
