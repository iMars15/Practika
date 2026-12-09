# Развёртывание под Windows

Поддерживаются нативные процессы Node.js на Windows с PowerShell 5.1+ и Планировщиком заданий. Контроллер и агент могут работать на одной Windows-машине или на разных машинах. Допустим смешанный кластер с Windows- и Linux-узлами. Для соединения контроллеру и агентам нужны доступная приватная сеть и TLS-сертификаты, выпущенные для адресов агентов.

1. Установите Node.js 22+ для всех пользователей. На администраторской машине подготовьте конфигурации и сертификаты по инструкции в README. Генератору нужен OpenSSL, поэтому его можно выполнить на отдельной машине с OpenSSL и перенести готовые папки.
2. Распакуйте проект на нужных машинах. Перенесите папку `controller` на машину контроллера и папку конкретного узла на машину агента. Папка с закрытым ключом УЦ остаётся на администраторской машине.
3. Откройте PowerShell от имени администратора в корне проекта. Запустите только нужную роль на каждой машине. При одновременной установке обеих ролей выполните обе команды.

   ```powershell
   .\deploy\install-windows.ps1 -Role controller -Config 'C:\setup\controller\controller.json'
   .\deploy\install-windows.ps1 -Role agent -Config 'C:\setup\node-a\agent.json'
   ```

   Установщик ожидает системный `node.exe` в папке `Program Files\nodejs`. При другом расположении укажите `-NodePath 'C:\path\to\node.exe'`. При расположении TLS-файлов отдельно от конфигурации укажите `-TlsDir`. Задания запускаются при загрузке Windows под разными встроенными учётными записями. В случае ошибки Планировщик повторяет запуск с минутным интервалом до 60 раз.

4. На каждой машине агента разрешите входящий TCP-порт 9100 только с приватного IP контроллера. Пример для встроенного брандмауэра Windows

   ```powershell
   New-NetFirewallRule -DisplayName 'BareCluster agent from controller' -Direction Inbound `
     -Action Allow -Protocol TCP -LocalPort 9100 -LocalAddress '10.42.0.11' -RemoteAddress '10.42.0.10'
   ```

   Укажите адрес агента в `-LocalAddress` и адрес контроллера в `-RemoteAddress`. Проверьте, что другие входящие правила не открывают этот порт для всех адресов. Реплики работают на `127.0.0.1`, а запросы к ним идут через контроллер.

## Проверка и управление

```powershell
Get-ScheduledTask -TaskName 'BareCluster-*' | Select-Object TaskName, State
Get-ScheduledTaskInfo -TaskName 'BareCluster-controller'
Get-ScheduledTaskInfo -TaskName 'BareCluster-agent'
```

В PowerShell на контроллере с правами администратора

```powershell
$config = Get-Content "$env:ProgramData\BareCluster-controller\controller.json" -Raw | ConvertFrom-Json
$base = "http://127.0.0.1:$($config.port)"
$headers = @{ Authorization = "Bearer $($config.adminToken)" }
Invoke-RestMethod "$base/status" -Headers $headers | ConvertTo-Json -Depth 10
Invoke-RestMethod "$base/app"

Invoke-RestMethod "$base/scale" -Method Put -Headers $headers -ContentType 'application/json' `
    -Body (@{ replicas = 4; autoscale = $false } | ConvertTo-Json)

Invoke-RestMethod "$base/nodes" -Method Put -Headers $headers -ContentType 'application/json' `
    -InFile 'C:\setup\controller\enroll-node-b.json'
```

Для имитации отказа узла выполните `Stop-ScheduledTask -TaskName 'BareCluster-agent'` на этом узле и проверьте `/status` на контроллере. Для восстановления выполните `Start-ScheduledTask -TaskName 'BareCluster-agent'`. Чтобы имитировать отказ реплики, выберите PID из `/status` и выполните `Stop-Process -Id PID -Force` на машине этой реплики.

Для локальной проверки без установки задач выполните `node --test` из корня проекта. Для просмотра ошибок запуска в консоли остановите задачу соответствующей роли и запустите Node.js с установленной конфигурацией. Например, для агента выполните команду ниже из PowerShell от имени администратора.

```powershell
node "$env:ProgramData\BareCluster-agent\src\agent.js" "$env:ProgramData\BareCluster-agent\agent.json"
```

После завершения работы в консоли запустите задачу снова.
