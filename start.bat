@echo off
chcp 65001 >nul
title FunPay Analytics Launcher

echo ========================================================
echo         FunPay Analytics - Запуск приложения
echo ========================================================
echo.

:: Проверка наличия Python
python --version >nul 2>&1
if errorlevel 1 (
    echo [ОШИБКА] Python не найден в системе!
    echo Пожалуйста, установите Python 3.10 или выше с официального сайта: https://www.python.org/
    echo Обязательно отметьте галочку "Add Python to PATH" при установке.
    echo.
    pause
    exit /b 1
)

:: Проверка и создание виртуального окружения
if not exist ".venv" (
    echo [+] Создание виртуального окружения (.venv)...
    python -m venv .venv
    if errorlevel 1 (
        echo [ОШИБКА] Не удалось создать виртуальное окружение.
        pause
        exit /b 1
    )
)

:: Установка зависимостей
if not exist ".venv\Lib\site-packages\fastapi" (
    echo [+] Установка необходимых зависимостей из requirements.txt...
    .venv\Scripts\python -m pip install --upgrade pip
    .venv\Scripts\pip install -r requirements.txt
    if errorlevel 1 (
        echo [ОШИБКА] Не удалось установить зависимости.
        pause
        exit /b 1
    )
)

:: Проверка наличия .env
if not exist ".env" (
    echo.
    echo --------------------------------------------------------
    echo Настройка FunPay Golden Key:
    echo Для загрузки реальных данных с вашего аккаунта FunPay требуется cookie "golden_key".
    echo Если вы хотите протестировать приложение без ключа на демо-данных, просто нажмите Enter.
    echo --------------------------------------------------------
    set /p "USER_KEY=Введите ваш FUNPAY_GOLDEN_KEY (или нажмите Enter для демо): "
    
    (
        echo FUNPAY_GOLDEN_KEY=%USER_KEY%
        echo ALLOWED_TG_ID=
        echo PORT=8080
    ) > .env
    echo [+] Файл .env успешно создан.
)

echo.
echo [+] Запуск веб-сервера FunPay Analytics...
echo [+] Открытие дашборда в браузере http://127.0.0.1:8080 ...
echo.
echo (Для остановки сервера просто закройте это окно или нажмите Ctrl+C)

start "" http://127.0.0.1:8080
.venv\Scripts\python app.py
pause
