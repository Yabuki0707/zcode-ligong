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

**Un wrapper CLI headless para tu instalación local de ZCode, con sesiones aisladas, control de permisos y trazas auditables.**

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-f97316?style=for-the-badge)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?style=for-the-badge&logo=node.js&logoColor=white)](package.json)
[![Zero Runtime Deps](https://img.shields.io/badge/deps-0_runtime-0ea5e9?style=for-the-badge)](package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=for-the-badge)](#inicio-rápido)
[![Audit](https://img.shields.io/badge/Audit-Thinking%20%2B%20Tools-a855f7?style=for-the-badge)](#auditoría-de-razonamiento-y-herramientas)

[**简体中文**](README.md) · [**English**](README.en.md) · [**日本語**](README.ja.md) · [**Español**](README.es.md)

</div>

---

## Qué problema resuelve

Si ya tienes ZCode instalado y con sesión iniciada en tu equipo, delegarle tareas desde otro agente, un script o un pipeline de CI suele chocar con varios problemas prácticos:

1. **Automatizar la interfaz gráfica es frágil.** Para automatización resulta mucho más fiable un solo comando que devuelva JSON o JSONL en streaming, al estilo de `pi -p`, `claude -p` o `codex exec`.
2. **Ejecutar `zcode.cjs -p` directamente suele fallar.** Sin las variables de entorno adecuadas no encuentra la configuración de proveedores, puede elegir uno distinto al esperado y no permite indicar `--model`.
3. **Las ejecuciones automáticas necesitan límites claros.** Un repositorio con `zcode.json` o `.zcode/config.json` puede cargar servidores MCP no deseados, y varias ejecuciones simultáneas pueden bloquear la base de datos o agotar límites de peticiones.
4. **Es difícil revisar qué ocurrió después.** Conviene poder consultar el razonamiento, las llamadas a herramientas y sus argumentos sin interferir con la base de datos principal del cliente de escritorio.

`zcode-ligong` no modifica la instalación de ZCode, no usa proxy y no tiene dependencias npm en runtime. Reutiliza tu sesión y configuración locales, aísla la base de datos en `~/.zcode-ligong/db/` por defecto, aplica reglas de permisos y límites de ejecución, y guarda trazas redactadas en disco.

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

### Sobrecarga y velocidad medidas

**Cero dependencias en runtime, el arranque CLI más rápido de su clase**: **1.3×** más rápido que `william0wang/zcode-acp`, **5.5×** más rápido que `openclaw/acpx` y **14.9×** más rápido que `zcode.cjs`; handshake ACP **5.2×** más rápido con **74% menos memoria** que `zcode-acp`.

| Proyecto | Dependencias de prod. | Arranque CLI (`--help`) | Handshake ACP / Memoria |
| --- | :---: | :---: | :---: |
| **`zcode-ligong`** | **0** | **151 ms** | **201 ms / 49.9 MB** |
| `william0wang/zcode-acp` (128★) | 16 paq. / 10.9 MB | 197 ms (1.3× más lento)\* | 1,043 ms (5.2× más lento) / 190.8 MB (3.8×) |
| `openclaw/acpx` (3,596★) | 76 paq. / 36.7 MB | 830 ms (5.5× más lento) | — (solo cliente) |
| `zcode.cjs` (motor `0.18.4`) | 0 | 2,252 ms (14.9× más lento) | — |

<sub>\* `zcode-acp --help` sale rápido; iniciar el servidor ACP carga todas sus dependencias. `trace list` (167 ms), `jobs list` (170 ms) y `config path` (179 ms) también bajan de 197 ms.</sub>

Resultados completos (incluidos proyectos Python, compatibilidad en Windows y el umbral de Rust) en **[docs/benchmarks.md](docs/benchmarks.md)**.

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

# Slot paralelo + disyuntores (salida 3) + guardarraíles de ruta + validación JSON
zcode-ligong -p "Resume src/ en JSON" \
  --slot worker-1 \
  --max-tool-calls 20 \
  --max-tokens 60000 \
  --allow-paths "src/**" \
  --deny-paths ".env,**/*.key" \
  --expect-json
```

---

## Auditoría de razonamiento y herramientas

Cada ejecución guarda una traza JSONL con secretos redactados en `~/.zcode-ligong/traces/<sessionId>.jsonl`:

```bash
zcode-ligong trace list
zcode-ligong trace search --denied --tool Bash --since 24h --limit 20
zcode-ligong trace stats --since 7d --group-by model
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

## Integraciones para Agentes, binarios y nota sobre MCP

- **Paquete de integración (recomendado)**: consulta [integrations/README.md](integrations/README.md) con [SKILL.md](integrations/zcode-ligong/SKILL.md) y plantillas de flujo de trabajo.
- **Binarios precompilados `zcl-core` (opcional, no obligatorio)**: la instalación principal recomendada es `git clone` + `npm link`. GitHub Releases solo incluye el binario auxiliar opcional en Rust (Windows / Linux / macOS y `SHA256SUMS.txt`), útil si quieres limpieza nativa de árboles de procesos en Windows o búsqueda paralela de trazas sin instalar Rust; configúralo con la ruta absoluta en `ZCODE_LIGONG_NATIVE_BIN`.
- **Nota sobre `zcode-ligong mcp` y `zcode-ligong acp` (NO recomendados, solo apoyo auxiliar)**: ambos adaptadores stdio existen únicamente para clientes que requieren MCP o ACP v1 (como `acpx`). Se recomienda invocar CLI + JSONL + `SKILL.md` directamente.
- **Novedades en v1.1.0**: `--resume-last` (aislado por `--slot` y `cwd`), `--json-schema` con reparación automática, `--retries` con backoff exponencial, `sessions list --source engine` / `usage` / `fork` / `compact` / `cancel-task`, `jobs wait` / `clean`, `worktree diff` / `apply`, arranque CLI rápido (`151 ms`) y corrección del esquema `.strict()` de permisos en ZCode `0.18.4` verificada en vivo con 5 tareas `bugfix-*` (**5/5 PASS, 0 fuera de alcance, promedio 25.5 s**; 3 con salida `0` y 2 frenadas por el límite de `200k` tokens tras escribir el arreglo; ver [docs/benchmarks.md](docs/benchmarks.md)).
- **Base desde v1.0.0**: `git worktree` gestionado / `--gate` / auditoría `diff`, diagnóstico de Node 22.16+/24 (`ZCODE_NODE`), suite `bench/` de 12 tareas, tabla de precios offline y exportación OTLP JSON, trabajos en segundo plano (`--detach` / `jobs`) y validación de adjuntos (`--attach`, rechazando symlinks y rutas fuera del workspace por defecto).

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
