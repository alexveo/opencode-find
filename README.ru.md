# opencode-find

Поиск по истории сессий OpenCode Desktop по смыслу и точной фразе.

[English](README.md) | [Русский](README.ru.md)

<img src="https://raw.githubusercontent.com/alexveo/opencode-find/main/docs/images/sidebar-ru.png" width="285" alt="Пункт в боковой панели">

## Поиск

- **Поиск по содержанию:** находит сессии по смыслу.
- **Точная фраза:** слова в кавычках `"…"`, `'…'`, `«…»`, `“…”` или `‘…’` ищутся дословно. Остальные слова запроса ищутся по смыслу. `"release notes"` находит `Release Notes` и `ReleaseNotes`, но не `release note`.

<img src="https://raw.githubusercontent.com/alexveo/opencode-find/main/docs/images/search-content-ru.png" width="537" alt="Результаты поиска по содержанию">

## Установка

Нужен OpenCode Desktop **2.6.4+** на **macOS или Linux**, Node.js **22.13+** и [Ollama](https://ollama.com/) для поиска по содержанию.

Поиск по содержанию индексирует историю сессий через [`@josxa/opencode-recall`](https://github.com/JosXa/opencode-recall) и ищет по смыслу с помощью локальной модели Ollama.

Установите плагин, рантайм и модель. С русскоязычным текстом лучше работает `embeddinggemma`:

```sh
opencode plugin add opencode-find
opencode plugin add @josxa/opencode-recall
ollama serve
ollama pull embeddinggemma
```

Или укажите оба плагина в глобальном `opencode.json(c)`:

```json
{
  "plugins": ["opencode-find", "@josxa/opencode-recall"]
}
```

Укажите `embeddinggemma` в `recall.jsonc` (обычно `~/.config/opencode/recall.jsonc`):

```jsonc
{
  "embeddings": {
    "model": "embeddinggemma"
  }
}
```

## Разработка

```sh
npm run helper:embed   # пересобрать встроенные копии помощника из src/
npm test               # тесты интерфейса, помощников и пакета
npm run test:real      # реальный поиск через материализованный помощник
npm run pack:check     # npm pack --dry-run --json
```

## Совместимость и ограничения

- macOS и Linux; Windows в этом выпуске не поддерживается.

## Лицензия

MIT. См. [LICENSE](LICENSE).
