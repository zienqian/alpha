---
name: hr
description: Manage Agent Teams personnel, skills, culture, and autonomy patrols via the built-in `alphacode hr` CLI command (search skills, hire or recall employees, equip/share/distill skills, archive employees, update culture.md, configure/trigger autonomy).
user-invocable: false
---

# HR & Talent Management (`alphacode hr`)

Use the built-in `alphacode hr` command via `run_cli` to manage employees, skills, culture, and autonomy. Run one clean `alphacode hr ...` command per call.

## Commands

- **Search available skills** (prioritizes internal distilled skills, then local library):
  ```bash
  alphacode hr search-skills "<query>"
  ```
- **Hire a new specialist or recall a dormant employee (0s)**:
  ```bash
  alphacode hr hire --name "<中文名>" --role "<岗位>" [--bio "<职责>"] [--skill-query "<关键词>"] [--policy readonly_doc|coding_worktree|qa_verify]
  ```
- **Equip a skill onto an employee** (local skill name, URL, or from another employee):
  ```bash
  alphacode hr equip-skill <employeeId> [--name "<skill>"] [--url "<url>"] [--from <employeeId>]
  ```
- **Share/copy a skill between colleagues (L&D)**:
  ```bash
  alphacode hr share-skill --from <fromEmployeeId> --to <toEmployeeId> --skill "<skillName>"
  ```
- **Distill a custom SKILL.md directly for an employee**:
  ```bash
  alphacode hr distill-skill <employeeId> --name "<kebab-name>" --description "<trigger summary>" --body "<markdown guide>"
  ```
- **Archive an employee into the dormant talent pool** (preserves all memory & skills; HR cannot be archived):
  ```bash
  alphacode hr archive <employeeId-or-name>
  ```
- **Archive long-idle non-permanent specialists**:
  ```bash
  alphacode hr archive-idle [--days 14]
  ```
- **Append a team taste/culture principle to `culture.md`**:
  ```bash
  alphacode hr update-culture --note "<principle>"
  ```
- **Configure autonomy patrol settings**:
  ```bash
  alphacode hr autonomy [--enabled true|false] [--daily-max 3] [--quiet-only true|false] [--projects "alpha,beta" | --all-projects]
  ```
- **Trigger an immediate autonomy patrol**:
  ```bash
  alphacode hr patrol [--project <projectId>] [--prefer-idea]
  ```
