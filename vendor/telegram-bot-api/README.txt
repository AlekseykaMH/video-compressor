Сюда кладётся telegram-bot-api.exe (локальный сервер Telegram Bot API) вместе с его DLL.
Файлы не хранятся в git: их собирает GitHub Actions из официальных исходников
https://github.com/tdlib/telegram-bot-api (job «Сервер Bot API» в .github/workflows/build-windows.yml)
и кладёт сюда перед сборкой установщика. Из этой папки они попадают в resources/telegram-bot-api.
Для запуска из исходников положи сюда telegram-bot-api (или задай путь в переменной VC_BOT_API_EXE).
