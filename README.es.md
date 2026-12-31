<div align="center">

```text
  ______              __        __    _                              
 /_  __/ _______ ____/ /__     / /   (_)____ ____  ____  ____ _      
  / /   / ___/ / __ / / _ \   / /   / / __ `/ __ \/ __ \/ __ `/      
 / /___/ /__/ / /_/ / /  __/ / /___/ / /_/ / /_/ / / / / /_/ /       
/_____/\___/_/\__,_/_/\___/ /_____/_/\__, /\____/_/ /_/\__, /        
                                    /____/            /____/         
```

# Zcode-Ligong (`zcode-ligong`)

**Convierte tu ZCode de escritorio en un obrero headless, auditable y al estilo `pi` para que otros agentes lo deleguen con confianza.**

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-f97316?style=for-the-badge)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?style=for-the-badge&logo=node.js&logoColor=white)](package.json)
[![Zero Runtime Deps](https://img.shields.io/badge/deps-0_runtime-0ea5e9?style=for-the-badge)](package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=for-the-badge)](#inicio-rápido)
[![Audit](https://img.shields.io/badge/Audit-Thinking%20%2B%20Tools-a855f7?style=for-the-badge)](#auditoría-de-razonamiento-y-herramientas)

[**简体中文**](README.md) · [**English**](README.en.md) · [**日本語**](README.ja.md) · [**Español**](README.es.md)

</div>

---

## En pocas palabras: ¿qué problema resuelve?

Ya tienes ZCode instalado, con tu sesión iniciada y tus modelos listos.  
Pero en cuanto quieres que **otro agente, un script o un pipeline de CI** le pida trabajo, aparecen cuatro muros:

1. **Automatizar la interfaz gráfica es frágil.** Quieres la experiencia de `pi -p`, `claude -p` o `codex exec`: un comando, salida JSON o JSONL en streaming.
2. **Ejecutar `zcode.cjs -p` a pelo falla.** Faltan variables de entorno de configuración, elige un proveedor equivocado por defecto y no ofrece `--model`.
3. **Las ejecuciones desatendidas necesitan frenos.** No quieres que un `zcode.json` de un repositorio no confiable lance servidores MCP ni que cinco subagentes disparen el límite de peticiones.
4. **Los subagentes caja negra dan miedo.** Necesitas revisar **qué pensó** (cadena de razonamiento) y **qué herramientas llamó**, sin bloquear la base de datos principal de 2 GB de tu ZCode.

**`zcode-ligong` resuelve los cuatro de golpe.**  
Sin parches, sin proxy de API y con cero dependencias de runtime. Habla directamente con `app-server --stdio`, aísla la base de datos de sesiones por defecto, aplica políticas fail-closed y guarda trazas con secretos ocultados.

---

## Comparativa rápida

| Característica | Automatización UI | `zcode.cjs -p` directo | **`zcode-ligong`** |
| --- | :---: | :---: | :---: |
| Headless (sin robar foco) | ❌ | ✅ | **✅** |
| Cero cambios al ZCode instalado | ✅ | ✅ | **✅** |
| No ensucia la lista del escritorio | ❌ | ✅ | **✅** |
| BD de sesiones aislada por defecto | ❌ | ❌ | **✅** |
| Modelo y razonamiento explícitos (`#max`) | ❌ | ❌ | **✅** |
| JSONL en streaming (estilo `pi`) | ❌ | ❌ | **✅** |
| Trazas de razonamiento y herramientas | ❌ | ❌ | **✅** |
| Protección fail-closed de config local | ❌ | ❌ | **✅** |
| Bloqueo de concurrencia por archivo | ❌ | ❌ | **✅** |
| Dependencias npm en runtime | — | — | **0** |

---

## Inicio rápido

```bash
git clone https://github.com/Yabuki0707/zcode-ligong.git zcode-ligong
cd zcode-ligong
npm link

zcode-ligong doctor
zcode-ligong models
```

```bash
# Modo plan (solo lectura) por defecto
zcode-ligong -p "Resume la responsabilidad de cada módulo en src/"

# Flujo JSONL en tiempo real para orquestadores y agentes padre
zcode-ligong -p "Busca casos límite en src/policy.mjs" --output jsonl

# Pasa un git diff directamente al perfil reviewer
git diff | zcode-ligong -p - --profile reviewer --output json

# Obrero de implementación con bloqueo de comandos peligrosos
zcode-ligong -p "Corrige el null check en parser.ts y ejecuta los tests" \
  --cwd ./my-repo \
  --profile worker \
  --deny-cmd "git\s+push\s+--force"

# Usa cualquier bundle .cjs personalizado sin tocar el principal
zcode-ligong -p "Hola" --engine "/path/to/custom-zcode.cjs"
```

---

## Auditoría de razonamiento y herramientas

Cada ejecución guarda una traza JSONL con secretos redactados en `~/.zcode-ligong/traces/<sessionId>.jsonl`:

```bash
zcode-ligong trace list
zcode-ligong inspect <sessionId>
zcode-ligong trace show <sessionId> --thinking-only
zcode-ligong trace show <sessionId> --tools-only --json
```

---

## Perfiles incluidos

Ejecuta `zcode-ligong config init` para generar `~/.zcode-ligong/config.json` (más plantillas en [profiles/examples.json](profiles/examples.json)):

| Perfil | Modo por defecto | Rol | Regla clave |
| --- | :---: | --- | --- |
| `reviewer` | `plan` | Revisor de código | Bloquea `Edit`, `Write`, `Bash` |
| `explorer` | `plan` | Explorador de repo | Bloquea `Edit`, `Write` |
| `worker` | `build` | Implementador acotado | Mantiene `trustProjectConfig: false` |

Prioridad: `CLI > variables de entorno > Perfil > config.json > valores por defecto`.

---

## Cómo funciona

```mermaid
flowchart LR
  Agent["Agente principal / Shell / CI"] --> CLI["zcode-ligong CLI"]
  CLI --> Guard["Puerta de seguridad\n(fail-closed + lock + política)"]
  Guard --> Engine["ZCode app-server local\n(solo lectura)"]
  Engine --> Audit["Trazas redactadas\n~/.zcode-ligong/traces/*.jsonl"]
  Engine --> IsoDB["BD aislada\n~/.zcode-ligong/db/db.sqlite"]
  Main["ZCode Desktop principal\n(~/.zcode/v2 & cli/db)"] -.->|"Solo lectura de auth/registro"| Engine
```

## Documentación y calidad

- [Arquitectura e ingeniería de calidad (zh)](docs/architecture.md)
- [Contrato de protocolo y eventos (zh)](docs/protocol.md)
- [Guía de integración como subagente (zh)](docs/subagent-guide.md)

```bash
npm run lint     # Análisis estático sin dependencias
npm test         # Tests unitarios e integración con mock app-server
npm run mutate   # Mutation testing sin dependencias
npm run check    # Ejecutar todo
```

## Licencia

Distribuido bajo [**MIT + No Capture License (MITNC-1.1)**](LICENSE) (`LicenseRef-MITNC-1.1`).  
Mantiene permisos tipo MIT para todos salvo los Grupos Controlados cubiertos por la Sección 2(a) (restricciones asimétricas a la investigación de IA o acceso VIP). Es una licencia **source-available**, no aprobada por OSI (GitHub la muestra como `Other`).
