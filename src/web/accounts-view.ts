// Puts the Bitbucket and Jira page on screen. What's typed lives in the fields alone, and the token's is emptied as it's sent.
import type { AccountsPart } from './accounts-page'
import { fill, find, setData } from './parts'

type Handlers = {
  /** Resolves to whether Bitbucket took them. */
  connect(email: string, token: string): Promise<boolean>
  disconnect(): void
  /** Resolves to whether it was saved. */
  saveTeam(typed: string): Promise<boolean>
}

export function createAccountsView(handlers: Handlers) {
  const bitbucket = find<HTMLFormElement>('#bitbucket')
  const email = find<HTMLInputElement>('#email')
  const token = find<HTMLInputElement>('#token')
  const connect = find<HTMLButtonElement>('#connect')
  const disconnect = find<HTMLButtonElement>('#disconnect')
  const jira = find<HTMLFormElement>('#jira')
  const team = find<HTMLInputElement>('#team')
  const save = find<HTMLButtonElement>('#save-team')
  let shown: AccountsPart | null = null
  /** What the page itself put in a field, so what someone typed is never replaced. */
  const filled = new Map<HTMLInputElement, string>()

  bitbucket.oninput = jira.oninput = drawButtons
  bitbucket.onsubmit = (event) => {
    event.preventDefault()
    if (connect.ariaDisabled === 'true') return
    const typed = token.value
    token.value = ''
    void handlers.connect(email.value, typed).then((isTaken) => isTaken || token.focus())
  }
  disconnect.onclick = () => disconnect.ariaDisabled === 'true' || handlers.disconnect()
  jira.onsubmit = (event) => {
    event.preventDefault()
    if (save.ariaDisabled === 'true') return
    void handlers.saveTeam(team.value).then((isSaved) => {
      if (!isSaved) return team.focus()
      // As it was understood, like the name out of a pasted link.
      team.value = shown!.team
      drawButtons()
    })
  }

  function fillField(field: HTMLInputElement, value: string): void {
    const before = filled.get(field) ?? ''
    if (field.value === before && before !== value) field.value = value
    filled.set(field, value)
  }

  function drawButton(button: HTMLButtonElement, isReady: boolean, isRunning: boolean): void {
    button.ariaDisabled = isReady ? null : 'true'
    button.classList.toggle('is-running', isRunning)
  }

  function drawButtons(): void {
    if (!shown) return
    const { isLocked, hasToken, isConnecting, isDisconnecting } = shown
    drawButton(connect, !isLocked && !!email.value.trim() && !!token.value.trim(), isConnecting)
    drawButton(disconnect, !isLocked && hasToken, isDisconnecting)
    drawButton(save, team.value.trim() !== shown.team, false)
  }

  return {
    draw(part: AccountsPart): void {
      const mark = find<HTMLElement>('.mark', bitbucket)
      setData(mark, 'mark', part.mark)
      fill(find('.name', bitbucket), part.name)
      const detail = find<HTMLElement>('.detail', bitbucket)
      fill(detail, part.detail)
      detail.title = typeof part.detail === 'string' ? part.detail : ''
      fillField(email, part.email)
      fillField(team, part.team)
      token.placeholder = part.hasToken ? 'Saved. Type another to replace it.' : ''
      email.readOnly = token.readOnly = part.isLocked
      find('span', connect).textContent = part.hasToken ? 'Replace token' : 'Connect'
      fill(find('.why', jira), part.teamNote)
      jira.classList.toggle('is-refused', part.isTeamRefused)
      shown = part
      drawButtons()
    }
  }
}
