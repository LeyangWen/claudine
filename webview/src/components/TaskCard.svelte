<script lang="ts">
  import { vscode, type Conversation } from '../lib/vscode';
  import { getCategoryDetails, toggleCardCollapsed, compactView, settings, upsertConversation, nextStar, forkLinks, parentTitleOf, lineageCode } from '../stores/conversations';
  import AgentAvatar from './AgentAvatar.svelte';
  import PromptInput from './PromptInput.svelte';

  import { afterUpdate, createEventDispatcher } from 'svelte';
  import { activityTick } from '../stores/activityTick';

  const dispatch = createEventDispatcher<{ sendDraft: string; deleteDraft: string; updateDraft: { id: string; title: string } }>();

  export let conversation: Conversation;
  export let compact: boolean = false;
  export let narrow: boolean = false;
  export let focused: boolean = false;
  export let searchQuery: string = '';
  export let isFirst: boolean = false;

  $: categoryDetails = getCategoryDetails(conversation.category);
  $: isCodex = conversation.provider === 'codex';
  $: providerName = isCodex ? 'Codex' : 'Claude';
  $: needsInteraction = conversation.status === 'needs-input' && !conversation.isInterrupted;

  // When summarization is ON, show summarized text (tooltip = original).
  // When OFF, show original text (tooltip = summary).
  $: hasSummary = !!conversation.originalTitle;
  $: displayTitle = (hasSummary && !$settings.enableSummarization) ? conversation.originalTitle! : conversation.title;
  $: titleTooltip = hasSummary
    ? ($settings.enableSummarization ? conversation.originalTitle! : conversation.title)
    : conversation.title;
  $: displayDescription = (conversation.originalDescription && !$settings.enableSummarization)
    ? conversation.originalDescription
    : conversation.description;
  $: descriptionTooltip = conversation.originalDescription
    ? ($settings.enableSummarization ? conversation.originalDescription : conversation.description)
    : conversation.description;

  // Fork lineage. Claude Code's Fork button opens the fork in the same tab, so
  // without it the parent's card and the fork's card look like one session twice.
  // Each card in a fork family has a letter (A = the original, then B, C, ... in
  // the order the forks were made); a fork shows "<parent letter>-<own letter>".
  function shownTitle(c: Conversation, summarized: boolean): string {
    return cleanTitle((c.originalTitle && !summarized) ? c.originalTitle : c.title);
  }
  function describe(c: Conversation, summarized: boolean): string {
    return `${lineageCode($forkLinks, c) ?? ''} “${shownTitle(c, summarized)}”`.trim();
  }
  $: forkParent = conversation.forkedFrom ? $forkLinks.byId.get(conversation.forkedFrom) : undefined;
  $: lineage = lineageCode($forkLinks, conversation);
  $: forkChildren = $forkLinks.forks.get(conversation.id) ?? [];
  $: forkedDate = conversation.forkedAt
    ? new Date(conversation.forkedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    : '';
  $: forkPill = lineage ?? (conversation.forkTitle ? 'fork' : '');

  // Last activity, shown on expanded cards: the transcript's last record, which a
  // move to Done does not change (updatedAt does). Older saved cards fall back.
  $: lastActivity = new Date(conversation.lastActivityAt ?? conversation.updatedAt);
  $: lastActivityLabel = formatLastActivity(lastActivity);
  $: lastActivityTooltip = `Last activity ${lastActivity.toLocaleString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  $: forkOrigin = forkParent
    ? `forked from ${describe(forkParent, $settings.enableSummarization)}${forkedDate ? ` on ${forkedDate}` : ''}`
    : conversation.forkTitle
      ? `forked from “${parentTitleOf(conversation.forkTitle)}” (not on this board)${forkedDate ? ` on ${forkedDate}` : ''}`
      : 'the original';
  $: forkTooltip = forkPill
    ? [
        lineage ? `${lineage}: ${forkOrigin}` : forkOrigin.charAt(0).toUpperCase() + forkOrigin.slice(1),
        forkChildren.length ? `Forks: ${forkChildren.map(c => describe(c, $settings.enableSummarization)).join(', ')}` : '',
      ].filter(Boolean).join('\n')
    : '';

  let cardEl: HTMLDivElement;
  let prevFocused = false;
  let descriptionExpanded = false;
  let latestExpanded = false;
  let openMenuVisible = false;
  let openMenuEl: HTMLDivElement;

  // Activity timer — counts while agents are actively working, pauses when awaiting user input.
  // Uses a single shared 1s tick (activityTick store) instead of per-card setInterval.
  $: isActive = conversation.agents.some(a => a.isActive)
    && !conversation.hasQuestion
    && !conversation.isInterrupted
    && conversation.status !== 'needs-input';
  let elapsedSeconds = 0;
  let timerStartTime = 0;
  let frozenElapsed: number | undefined;
  let wasActive = false;

  $: handleActiveChange(isActive);

  function handleActiveChange(active: boolean) {
    if (active === wasActive) return;
    if (active) {
      timerStartTime = Date.now();
      frozenElapsed = undefined;
      elapsedSeconds = 0;
    } else {
      frozenElapsed = elapsedSeconds;
    }
    wasActive = active;
  }

  // Recalculate elapsed time on each shared tick (only when active)
  $: if (isActive && $activityTick >= 0) {
    elapsedSeconds = Math.floor((Date.now() - timerStartTime) / 1000);
  }

  /** "14:05" today, "Dec 14 14:05" this year, "Dec 14, 2025" before that. */
  function formatLastActivity(date: Date): string {
    if (isNaN(date.getTime())) return '';
    const now = new Date();
    const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    if (date.toDateString() === now.toDateString()) return time;
    if (date.getFullYear() === now.getFullYear()) {
      return `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${time}`;
    }
    return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function formatElapsed(seconds: number): string {
    if (seconds < 60) return `${seconds}\u2033`;
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    if (secs === 0) return `${mins}\u2032`;
    return `${mins}\u2032\u2009${secs}\u2033`;
  }

  $: showTimer = isActive || frozenElapsed !== undefined;
  $: timerDisplay = isActive ? formatElapsed(elapsedSeconds) : (frozenElapsed !== undefined ? formatElapsed(frozenElapsed) : '');

  afterUpdate(() => {
    if (focused && !prevFocused && cardEl) {
      cardEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
    prevFocused = focused;
  });

  function cleanTitle(text: string): string {
    return text.replace(/<[a-zA-Z_:-]+[^>]*>[\s\S]*?<\/[a-zA-Z_:-]+>/g, '').trim() || text;
  }

  function escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * SECURITY: Returns an HTML string safe for use with {@html}.
   * All text is escaped FIRST via escapeHtml(), then <mark> tags are injected
   * only around the already-escaped content. The $1 capture group can never
   * contain HTML because it matches against the escaped string.
   * Any changes to this function MUST preserve the escape-first-then-inject order.
   */
  function highlight(text: string): string {
    if (!searchQuery.trim() || !text) return escapeHtml(text);
    const escaped = escapeHtml(text);
    const q = searchQuery.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return escaped.replace(
      new RegExp(`(${q})`, 'gi'),
      '<mark class="search-hl">$1</mark>'
    );
  }

  function handleToggleCollapse() {
    toggleCardCollapsed(conversation.id);
  }

  $: starLabel = conversation.star === 'starred' ? 'Starred: click to mark paused'
    : conversation.star === 'paused' ? 'Paused: click to mark almost done'
    : conversation.star === 'almost-done' ? 'Almost done: click to clear'
    : 'Star conversation';

  function handleCycleStar(e: MouseEvent) {
    e.stopPropagation();
    e.preventDefault();
    if (conversation.isDraft) return;
    vscode.postMessage({ type: 'cycleStar', conversationId: conversation.id });
    // Optimistic update. Board columns come from their own store, so go
    // through upsertConversation rather than updating `conversations` alone.
    upsertConversation({ ...conversation, star: nextStar(conversation.star) });
  }

  // The arrow at the right end of a card sends it to Done. Unlike dragging it
  // there, it leaves a running session alone: a stray click on a small hover
  // button must not interrupt an agent. If the session is still working, its
  // next message brings the card back out of Done.
  function handleMoveToDone(e: MouseEvent) {
    e.stopPropagation();
    if (conversation.isDraft) return;
    vscode.postMessage({ type: 'moveConversation', conversationId: conversation.id, newStatus: 'done', interrupt: false });
    upsertConversation({ ...conversation, status: 'done' });
  }

  function handleOpenConversation() {
    if (vscode.isStandalone) {
      openMenuVisible = !openMenuVisible;
    } else {
      vscode.postMessage({ type: 'openConversation', conversationId: conversation.id });
    }
  }

  function handleOpenAs(target: 'terminal' | 'vscode') {
    openMenuVisible = false;
    vscode.postMessage({ type: 'openConversationAs', conversationId: conversation.id, target });
  }

  function handleClickOutsideMenu(e: MouseEvent) {
    if (openMenuVisible && openMenuEl && !openMenuEl.contains(e.target as Node)) {
      openMenuVisible = false;
    }
  }

  function handleSendPrompt(event: CustomEvent<string>) {
    vscode.postMessage({ type: 'sendPrompt', conversationId: conversation.id, prompt: event.detail });
  }

  function handleGitBranchClick() {
    vscode.postMessage({ type: 'openGitBranch', conversationId: conversation.id, branch: conversation.gitBranch });
  }

  function toggleDescription() {
    if (window.getSelection()?.toString()) return;
    descriptionExpanded = !descriptionExpanded;
  }
  function toggleLatest() {
    if (window.getSelection()?.toString()) return;
    latestExpanded = !latestExpanded;
  }
</script>

<svelte:window on:click={handleClickOutsideMenu} />

{#if conversation.isDraft}
  <!-- Draft view: just the prompt text + send button -->
  <div class="task-card draft">
    <div class="drag-handle" title="Drag to move">
      <svg viewBox="0 0 6 10" fill="currentColor"><circle cx="1.5" cy="1.5" r="1"/><circle cx="4.5" cy="1.5" r="1"/><circle cx="1.5" cy="5" r="1"/><circle cx="4.5" cy="5" r="1"/><circle cx="1.5" cy="8.5" r="1"/><circle cx="4.5" cy="8.5" r="1"/></svg>
    </div>
    <textarea
      class="draft-prompt-input"
      rows="1"
      on:input={(e) => {
        const ta = e.currentTarget;
        dispatch('updateDraft', { id: conversation.id, title: ta.value });
        ta.style.height = 'auto';
        ta.style.height = ta.scrollHeight + 'px';
      }}
      on:keydown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); dispatch('sendDraft', conversation.id); } }}
      placeholder="Describe your idea..."
    >{conversation.title}</textarea>
    <button class="draft-delete" on:click={() => dispatch('deleteDraft', conversation.id)} title="Delete idea">
      <svg viewBox="0 0 16 16" fill="currentColor"><path d="M4.646 4.646a.5.5 0 0 1 .708 0L8 7.293l2.646-2.647a.5.5 0 0 1 .708.708L8.707 8l2.647 2.646a.5.5 0 0 1-.708.708L8 8.707l-2.646 2.647a.5.5 0 0 1-.708-.708L7.293 8 4.646 5.354a.5.5 0 0 1 0-.708z"/></svg>
    </button>
    <button class="draft-send" on:click={() => dispatch('sendDraft', conversation.id)} title="Start conversation">
      <svg viewBox="0 0 16 16" fill="currentColor"><path d="M8 15l-.7-.7L11.6 10H2V9h9.6L7.3 4.7 8 4l6 6-6 5z" transform="rotate(-90 8 9.5)"/></svg>
    </button>
  </div>

{:else if narrow}
  <!-- Narrow column view: icon + badges only -->
  <div
    bind:this={cardEl}
    class="task-card narrow-card"
    class:has-error={conversation.hasError}
    class:almost-done={conversation.star === 'almost-done'}
    class:provider-codex={conversation.provider === 'codex'}
    class:provider-claude={conversation.provider !== 'codex'}
    class:focused
    style="--category-color: {categoryDetails.color}; --provider-color: {isCodex ? 'rgba(110, 231, 183, 0.48)' : 'rgba(251, 191, 137, 0.48)'}"
    title={[providerName, cleanTitle(displayTitle), forkTooltip].filter(Boolean).join('\n')}
  >
    <div class="drag-handle narrow-drag" title="Drag to move">
      <svg viewBox="0 0 6 10" fill="currentColor"><circle cx="1.5" cy="1.5" r="1"/><circle cx="4.5" cy="1.5" r="1"/><circle cx="1.5" cy="5" r="1"/><circle cx="4.5" cy="5" r="1"/><circle cx="1.5" cy="8.5" r="1"/><circle cx="4.5" cy="8.5" r="1"/></svg>
    </div>
    {#if conversation.star === 'starred'}
      <span class="narrow-star" title="Starred">★</span>
    {:else if conversation.star === 'paused'}
      <span class="narrow-star paused" title="Paused"><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="3" width="3" height="10" rx="1"/><rect x="9" y="3" width="3" height="10" rx="1"/></svg></span>
    {:else if conversation.star === 'almost-done'}
      <span class="narrow-star almost-done" title="Almost done"><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 8V3.5a4.5 4.5 0 1 1-4.5 4.5z" fill="currentColor" stroke="none"/></svg></span>
    {/if}
    {#if conversation.icon}
      <img class="narrow-icon" src={conversation.icon} alt="" />
    {:else}
      <span class="narrow-cat" style="background:{categoryDetails.color}">{categoryDetails.icon}</span>
    {/if}
    {#if conversation.hasError}
      <span class="narrow-status-badge narrow-badge-error" title={conversation.errorMessage || 'Error'}>!</span>
    {:else if conversation.isRateLimited}
      <span class="narrow-status-badge narrow-badge-ratelimit" title="Rate limited">&#9208;</span>
    {:else if conversation.isInterrupted}
      <span class="narrow-status-badge narrow-badge-interrupted" title="Interrupted">ꝇ</span>
    {:else if conversation.hasQuestion}
      <span class="narrow-status-badge narrow-badge-question" title="Question">?</span>
    {/if}
    {#if focused}
      <span class="narrow-focused-eyes" title="Currently viewed">👀</span>
    {/if}
    {#if conversation.agents.some(a => a.isActive)}
      <span class="narrow-dot narrow-dot-active"></span>
    {/if}
    {#if conversation.sidechainSteps?.length}
      {@const lastStep = conversation.sidechainSteps[conversation.sidechainSteps.length - 1]}
      <span class="narrow-dot narrow-dot-sc narrow-sc-{lastStep.status}" title={lastStep.toolName || 'Subagent'}></span>
    {/if}
  </div>

{:else if compact}
  <!-- Compact view: single row -->
  <div
    bind:this={cardEl}
    class="task-card compact"
    class:has-error={conversation.hasError}
    class:almost-done={conversation.star === 'almost-done'}
    class:provider-codex={conversation.provider === 'codex'}
    class:provider-claude={conversation.provider !== 'codex'}
    class:focused
    style="--category-color: {categoryDetails.color}; --provider-color: {isCodex ? 'rgba(110, 231, 183, 0.48)' : 'rgba(251, 191, 137, 0.48)'}"
  >
    <div class="drag-handle" title="Drag to move">
      <svg viewBox="0 0 6 10" fill="currentColor"><circle cx="1.5" cy="1.5" r="1"/><circle cx="4.5" cy="1.5" r="1"/><circle cx="1.5" cy="5" r="1"/><circle cx="4.5" cy="5" r="1"/><circle cx="1.5" cy="8.5" r="1"/><circle cx="4.5" cy="8.5" r="1"/></svg>
    </div>
    {#if conversation.hasError}
      <span class="error-badge-inline" title={conversation.errorMessage || 'Error'}>!</span>
    {:else if conversation.isRateLimited}
      <span class="ratelimit-badge-inline" title="Rate limited">&#9208;</span>
    {:else if conversation.isInterrupted}
      <span class="interrupted-badge-inline" title="Tool interrupted">ꝇ</span>
    {:else if conversation.hasQuestion}
      <span class="question-badge-inline" title="Waiting for input">?</span>
    {/if}
    {#if focused}
      <span class="eye-icon" title="Currently viewed">👀</span>
    {/if}
    <div class="compact-icon-col">
      {#if conversation.icon}
        <div class="compact-thumb-wrap thumb-hover-trigger">
          <img class="compact-thumb" src={conversation.icon} alt="" />
          <div class="thumb-hover-popup"><img src={conversation.icon} alt="Task icon" /></div>
        </div>
      {:else}
        <span class="compact-badge" style="background:{categoryDetails.color}">{categoryDetails.icon}</span>
      {/if}
      {#if showTimer}
        <span class="activity-timer-inline" class:paused={!isActive}>{timerDisplay}</span>
      {/if}
    </div>
    <div class="title-wrap compact-title-wrap">
      <button class="compact-title-btn" on:click={handleOpenConversation} title={titleTooltip}>{@html highlight(cleanTitle(displayTitle))}</button>
      {#if openMenuVisible}
        <div class="open-menu" bind:this={openMenuEl}>
          <button class="open-menu-item" on:click={() => handleOpenAs('terminal')}>
            <svg viewBox="0 0 16 16" fill="currentColor"><path d="M6 9l3-3-3-3-.7.7L7.6 6 5.3 8.3 6 9zm4 1H7v1h3v-1zM1 2.5A1.5 1.5 0 012.5 1h11A1.5 1.5 0 0115 2.5v11a1.5 1.5 0 01-1.5 1.5h-11A1.5 1.5 0 011 13.5v-11zM2.5 2a.5.5 0 00-.5.5v11a.5.5 0 00.5.5h11a.5.5 0 00.5-.5v-11a.5.5 0 00-.5-.5h-11z"/></svg>
            Open in Terminal
          </button>
          <button class="open-menu-item" on:click={() => handleOpenAs('vscode')}>
            <svg viewBox="0 0 16 16" fill="currentColor"><path d="M10.94 1L6 5.63 2.36 3 1 3.87l3.5 3.12L1 10.12 2.36 13 6 10.37 10.94 15 15 13.13V2.87L10.94 1zm.56 10.76l-4-3.07v-.38l4-3.07v6.52z"/></svg>
            Open in VSCode
          </button>
        </div>
      {/if}
    </div>
    {#if forkPill}
      <span class="fork-pill" title={forkTooltip}><svg class="fork-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5 5.372v.878c0 .414.336.75.75.75h4.5a.75.75 0 0 0 .75-.75v-.878a2.25 2.25 0 1 1 1.5 0v.878a2.25 2.25 0 0 1-2.25 2.25h-1.5v2.128a2.251 2.251 0 1 1-1.5 0V8.5h-1.5A2.25 2.25 0 0 1 3.5 6.25v-.878a2.25 2.25 0 1 1 1.5 0ZM5 3.25a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Zm6.75.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm-3 8.75a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Z"/></svg>{forkPill}</span>
    {/if}
    {#if conversation.sidechainSteps?.length}
      <div class="sidechain-dots compact" title="Subagent activity">
        {#each conversation.sidechainSteps as step}
          <span class="sc-dot sc-dot-{step.status}" title={step.toolName || step.status}></span>
        {/each}
      </div>
    {/if}
    {#if conversation.agents.some(a => a.isActive)}
      <div class="compact-agents">
        {#each conversation.agents.filter(a => a.isActive) as agent (agent.id)}
          <AgentAvatar {agent} size="small" />
        {/each}
      </div>
    {/if}
    {#if isFirst}
      <span class="first-badge" title="This is were it all started for this project">Genesis</span>
    {/if}
    <button
      class="star-btn"
      class:starred={conversation.star === 'starred'}
      class:paused={conversation.star === 'paused'}
      class:almost-done={conversation.star === 'almost-done'}
      on:click={handleCycleStar}
      title={starLabel}
      aria-label={starLabel}
    >
      {#if conversation.star === 'paused'}
        <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="3" width="3" height="10" rx="1"/><rect x="9" y="3" width="3" height="10" rx="1"/></svg>
      {:else if conversation.star === 'almost-done'}
        <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 8V3.5a4.5 4.5 0 1 1-4.5 4.5z" fill="currentColor" stroke="none"/></svg>
      {:else}
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.4l1.7 4.65 4.96.19-3.9 3.06 1.35 4.76L8 11.3l-4.11 2.76 1.35-4.76-3.9-3.06 4.96-.19z"/></svg>
      {/if}
    </button>
    <!-- With compact view on every card is compact, so the chevron would do nothing. -->
    {#if !$compactView}
      <button class="collapse-toggle" on:click={handleToggleCollapse} title="Expand card">
        <svg viewBox="0 0 16 16" fill="currentColor"><path d="M5.7 13.7L5 13l4.6-4.6L5 3.7l.7-.7 5.3 5.3-5.3 5.4z"/></svg>
      </button>
    {/if}
    {#if conversation.status !== 'done'}
      <button class="done-btn" on:click={handleMoveToDone} title="Move to Done" aria-label="Move to Done">
        <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M1 8a.5.5 0 0 1 .5-.5h8.793L7.146 4.354a.5.5 0 1 1 .708-.708l4 4a.5.5 0 0 1 0 .708l-4 4a.5.5 0 0 1-.708-.708L10.293 8.5H1.5A.5.5 0 0 1 1 8Z"/><path d="M13.5 3a.5.5 0 0 1 .5.5v9a.5.5 0 0 1-1 0v-9a.5.5 0 0 1 .5-.5Z"/></svg>
      </button>
    {/if}
  </div>

{:else}
  <!-- Full view -->
  <div
    bind:this={cardEl}
    class="task-card"
    class:has-error={conversation.hasError}
    class:almost-done={conversation.star === 'almost-done'}
    class:has-question={conversation.hasQuestion}
    class:needs-input={needsInteraction}
    class:provider-codex={conversation.provider === 'codex'}
    class:provider-claude={conversation.provider !== 'codex'}
    class:focused
    style="--category-color: {categoryDetails.color}; --provider-color: {isCodex ? 'rgba(110, 231, 183, 0.48)' : 'rgba(251, 191, 137, 0.48)'}"
  >
    {#if conversation.hasError}
      <div class="error-badge" title={conversation.errorMessage || 'Error occurred'}>!</div>
    {:else if conversation.isRateLimited}
      <div class="ratelimit-badge" title={conversation.rateLimitResetDisplay ? `Rate limited \u00b7 resets ${conversation.rateLimitResetDisplay}` : 'Rate limited'}>&#9208;</div>
    {:else if conversation.isInterrupted}
      <div class="interrupted-badge" title="Tool interrupted">ꝇ</div>
    {:else if conversation.hasQuestion}
      <div class="question-badge" title="Waiting for input">?</div>
    {/if}

    {#if focused}
      <div class="focused-indicator" class:has-badge={conversation.hasError || conversation.isInterrupted || conversation.hasQuestion} title="Currently viewing this conversation">👀</div>
    {/if}

    <!-- Header (click title to open conversation) -->
    <div class="card-header">
      <div class="drag-handle" title="Drag to move">
        <svg viewBox="0 0 6 10" fill="currentColor"><circle cx="1.5" cy="1.5" r="1"/><circle cx="4.5" cy="1.5" r="1"/><circle cx="1.5" cy="5" r="1"/><circle cx="4.5" cy="5" r="1"/><circle cx="1.5" cy="8.5" r="1"/><circle cx="4.5" cy="8.5" r="1"/></svg>
      </div>
      {#if $settings.showTaskIcon}
        {#if conversation.icon}
          <div class="icon-badge thumb-hover-trigger">
            <img src={conversation.icon} alt="" />
            <div class="thumb-hover-popup"><img src={conversation.icon} alt="Task icon" /></div>
          </div>
        {:else}
          <div class="category-badge" title={categoryDetails.label}>
            <span class="category-icon">{categoryDetails.icon}</span>
          </div>
        {/if}
      {/if}
      <div class="title-wrap">
        <button class="title-btn" on:click={handleOpenConversation} title={titleTooltip}>
          {@html highlight(cleanTitle(displayTitle))}
        </button>
        {#if openMenuVisible}
          <div class="open-menu" bind:this={openMenuEl}>
            <button class="open-menu-item" on:click={() => handleOpenAs('terminal')}>
              <svg viewBox="0 0 16 16" fill="currentColor"><path d="M6 9l3-3-3-3-.7.7L7.6 6 5.3 8.3 6 9zm4 1H7v1h3v-1zM1 2.5A1.5 1.5 0 012.5 1h11A1.5 1.5 0 0115 2.5v11a1.5 1.5 0 01-1.5 1.5h-11A1.5 1.5 0 011 13.5v-11zM2.5 2a.5.5 0 00-.5.5v11a.5.5 0 00.5.5h11a.5.5 0 00.5-.5v-11a.5.5 0 00-.5-.5h-11z"/></svg>
              Open in Terminal
            </button>
            <button class="open-menu-item" on:click={() => handleOpenAs('vscode')}>
              <svg viewBox="0 0 16 16" fill="currentColor"><path d="M10.94 1L6 5.63 2.36 3 1 3.87l3.5 3.12L1 10.12 2.36 13 6 10.37 10.94 15 15 13.13V2.87L10.94 1zm.56 10.76l-4-3.07v-.38l4-3.07v6.52z"/></svg>
              Open in VSCode
            </button>
          </div>
        {/if}
      </div>
      {#if isFirst}
        <span class="first-badge" title="This is were it all started for this project">Genesis</span>
      {/if}
      {#if showTimer}
        <span class="activity-timer" class:paused={!isActive}>{timerDisplay}</span>
      {/if}
      <button
        class="star-btn"
        class:starred={conversation.star === 'starred'}
        class:paused={conversation.star === 'paused'}
        class:almost-done={conversation.star === 'almost-done'}
        on:click={handleCycleStar}
        title={starLabel}
        aria-label={starLabel}
      >
        {#if conversation.star === 'paused'}
          <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="3" width="3" height="10" rx="1"/><rect x="9" y="3" width="3" height="10" rx="1"/></svg>
        {:else if conversation.star === 'almost-done'}
          <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 8V3.5a4.5 4.5 0 1 1-4.5 4.5z" fill="currentColor" stroke="none"/></svg>
        {:else}
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.4l1.7 4.65 4.96.19-3.9 3.06 1.35 4.76L8 11.3l-4.11 2.76 1.35-4.76-3.9-3.06 4.96-.19z"/></svg>
        {/if}
      </button>
      {#if !$compactView}
        <button class="collapse-toggle" on:click={handleToggleCollapse} title="Collapse card">
          <svg viewBox="0 0 16 16" fill="currentColor"><path d="M10.3 2.3L11 3 6.4 7.6 11 12.3l-.7.7L5 7.7l5.3-5.4z"/></svg>
        </button>
      {/if}
      {#if conversation.status !== 'done'}
        <button class="done-btn" on:click={handleMoveToDone} title="Move to Done" aria-label="Move to Done">
          <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M1 8a.5.5 0 0 1 .5-.5h8.793L7.146 4.354a.5.5 0 1 1 .708-.708l4 4a.5.5 0 0 1 0 .708l-4 4a.5.5 0 0 1-.708-.708L10.293 8.5H1.5A.5.5 0 0 1 1 8Z"/><path d="M13.5 3a.5.5 0 0 1 .5.5v9a.5.5 0 0 1-1 0v-9a.5.5 0 0 1 .5-.5Z"/></svg>
        </button>
      {/if}
    </div>

    <!-- Description (click to expand) -->
    {#if $settings.showTaskDescription && conversation.description}
      <!-- svelte-ignore a11y-no-noninteractive-element-to-interactive-role -->
      <p
        class="description"
        class:expanded={descriptionExpanded}
        on:click={toggleDescription}
        on:keydown={(e) => e.key === 'Enter' && toggleDescription()}
        role="button"
        tabindex="0"
        title={descriptionTooltip}
      >{@html highlight(displayDescription)}</p>
    {/if}

    <!-- Latest message (click to expand) -->
    {#if $settings.showTaskLatest && conversation.lastMessage}
      <div
        class="last-message"
        class:expanded={latestExpanded}
        on:click={toggleLatest}
        on:keydown={(e) => e.key === 'Enter' && toggleLatest()}
        role="button"
        tabindex="0"
      >
        <span class="message-label">Latest:</span>
        <span class="message-text">{@html highlight(conversation.lastMessage)}</span>
      </div>
    {/if}

    <!-- Git branch + Agents on same line (#10) -->
    <div class="meta-row">
      {#if $settings.showTaskGitBranch && conversation.gitBranch}
        <button class="git-branch" on:click={handleGitBranchClick} title="Open in source control">
          <svg class="git-icon" viewBox="0 0 16 16" fill="currentColor">
            <path d="M11.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5zm-2.25.75a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.492 2.492 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25zM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5zM3.5 3.25a.75.75 0 1 1 1.5 0 .75.75 0 0 1-1.5 0z"/>
          </svg>
          <span class="branch-name">{@html highlight(conversation.gitBranch || '')}</span>
        </button>
      {/if}
      {#if forkPill}
        <span class="fork-pill" title={forkTooltip}><svg class="fork-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5 5.372v.878c0 .414.336.75.75.75h4.5a.75.75 0 0 0 .75-.75v-.878a2.25 2.25 0 1 1 1.5 0v.878a2.25 2.25 0 0 1-2.25 2.25h-1.5v2.128a2.251 2.251 0 1 1-1.5 0V8.5h-1.5A2.25 2.25 0 0 1 3.5 6.25v-.878a2.25 2.25 0 1 1 1.5 0ZM5 3.25a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Zm6.75.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm-3 8.75a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Z"/></svg>{forkPill}</span>
      {/if}
      {#if conversation.sidechainSteps?.length}
        <div class="sidechain-dots" title="Subagent activity">
          {#each conversation.sidechainSteps as step}
            <span class="sc-dot sc-dot-{step.status}" title={step.toolName || step.status}></span>
          {/each}
        </div>
      {/if}
      {#if lastActivityLabel}
        <span class="last-activity" title={lastActivityTooltip}>{lastActivityLabel}</span>
      {/if}
      {#if conversation.agents.some(a => a.isActive)}
        <div class="agents-row">
          {#each conversation.agents.filter(a => a.isActive) as agent (agent.id)}
            <AgentAvatar {agent} />
          {/each}
        </div>
      {/if}
    </div>

    <!-- Respond button for needs-input -->
    {#if needsInteraction}
      <button class="action-btn" on:click={handleOpenConversation}>
        <svg viewBox="0 0 16 16" fill="currentColor">
          <path d="M1.5 8a6.5 6.5 0 1 1 13 0 6.5 6.5 0 0 1-13 0zM8 0a8 8 0 1 0 0 16A8 8 0 0 0 8 0zm.5 4.75a.75.75 0 0 0-1.5 0v3.5a.75.75 0 0 0 .471.696l2 .75a.75.75 0 1 0 .558-1.392L8.5 7.648V4.75z"/>
        </svg>
        Respond
      </button>
    {/if}

    <PromptInput on:submit={handleSendPrompt} />
  </div>
{/if}

<style>
  /* Search highlight injected via {@html} — must be :global to style dynamic content */
  :global(.search-hl) { background: #e2b714; color: #1e1e1e; border-radius: 2px; padding: 0 2px; }

  /* ---- Draft card ---- */
  .task-card.draft {
    display: flex; align-items: flex-start; gap: 6px;
    padding: 6px 8px; margin-bottom: 4px; border-radius: 6px;
    border-left: 2px dashed var(--vscode-disabledForeground, #6b6b6b);
    background: var(--vscode-editor-background, #1e1e1e);
    border-top: 1px dashed var(--vscode-panel-border, #404040);
    border-right: 1px dashed var(--vscode-panel-border, #404040);
    border-bottom: 1px dashed var(--vscode-panel-border, #404040);
    opacity: 0.85;
  }
  .task-card.draft:hover { opacity: 1; box-shadow: 0 1px 4px rgba(0,0,0,0.15); }
  .draft-prompt-input {
    flex: 1; min-width: 0;
    font-size: 10px;
    color: var(--vscode-input-foreground, #cccccc);
    resize: none; overflow: hidden;
    background: transparent;
    border: none; border-bottom: 1px dashed var(--vscode-panel-border, #404040);
    outline: none; padding: 2px 0;
    font-family: inherit;
  }
  .draft-prompt-input:focus { border-bottom-color: var(--vscode-focusBorder, #007acc); }
  .draft-prompt-input::placeholder { color: var(--vscode-input-placeholderForeground, #888); font-style: italic; }
  .draft-delete {
    flex-shrink: 0; width: 22px; height: 22px;
    display: flex; align-items: center; justify-content: center;
    background: none; border: 1px solid var(--vscode-panel-border, #404040);
    color: var(--vscode-disabledForeground, #6b6b6b);
    border-radius: 4px; cursor: pointer;
    transition: all 0.15s; opacity: 0;
  }
  .task-card.draft:hover .draft-delete { opacity: 1; }
  .draft-delete:hover { color: #ef4444; border-color: #ef4444; }
  .draft-delete svg { width: 11px; height: 11px; }
  .draft-send {
    flex-shrink: 0; width: 22px; height: 22px;
    display: flex; align-items: center; justify-content: center;
    background: var(--vscode-button-background, #0e639c);
    color: var(--vscode-button-foreground, #ffffff);
    border: none; border-radius: 4px; cursor: pointer;
    transition: background-color 0.15s;
  }
  .draft-send:hover { background: var(--vscode-button-hoverBackground, #1177bb); }
  .draft-send svg { width: 11px; height: 11px; }

  /* ---- Full card ---- */
  .task-card {
    position: relative;
    background: var(--vscode-editor-background, #1e1e1e);
    border: 1px solid var(--vscode-panel-border, #404040);
    border-radius: 8px;
    padding: 10px;
    margin-bottom: 6px;
    transition: all 0.15s ease;
    user-select: text;
    border-left: 3px solid var(--category-color);
  }
  .task-card.provider-codex::after,
  .task-card.provider-claude::after {
    content: '';
    position: absolute;
    inset: 0;
    border: 1px solid var(--provider-color);
    border-radius: inherit;
    pointer-events: none;
    z-index: 1;
  }
  .task-card:hover { border-color: var(--vscode-focusBorder, #007acc); box-shadow: 0 2px 8px rgba(0,0,0,0.2); }
  /* Almost done: a red ring and glow so the card stands out across the board.
     After :hover so hovering keeps it red; the left edge keeps the category color. */
  .task-card.almost-done {
    border-color: #ff2d2d;
    border-left-color: var(--category-color);
    background: rgba(255,45,45,0.08);
    box-shadow: 0 0 0 1px #ff2d2d, 0 0 10px rgba(255,45,45,0.55);
  }
  .task-card.has-error { border-color: #ef4444; background: rgba(239,68,68,0.05); }
  .task-card.needs-input { border-color: #f59e0b; background: rgba(245,158,11,0.05); }
  .task-card.focused { outline: 2px solid var(--vscode-focusBorder, #007acc); outline-offset: 1px; }

  .error-badge {
    position: absolute; top: -6px; right: -6px; width: 18px; height: 18px;
    background: #ef4444; color: white; border-radius: 50%;
    display: flex; align-items: center; justify-content: center;
    font-size: 10px; font-weight: bold; z-index: 1;
  }
  .interrupted-badge {
    position: absolute; top: -6px; right: -6px; width: 18px; height: 18px;
    background: #6b7280; color: white; border-radius: 50%;
    display: flex; align-items: center; justify-content: center;
    font-size: 10px; font-weight: bold; z-index: 1;
  }
  .question-badge {
    position: absolute; top: -6px; right: -6px; width: 18px; height: 18px;
    background: #f59e0b; color: white; border-radius: 50%;
    display: flex; align-items: center; justify-content: center;
    font-size: 10px; font-weight: bold; z-index: 1;
  }
  .ratelimit-badge {
    position: absolute; top: -6px; right: -6px; width: 18px; height: 18px;
    background: #f59e0b; color: white; border-radius: 50%;
    display: flex; align-items: center; justify-content: center;
    font-size: 9px; z-index: 1;
  }
  .task-card.has-question { border-color: #f59e0b; background: rgba(245,158,11,0.05); }

  .focused-indicator {
    position: absolute; top: -8px; right: -6px;
    font-size: 13px; line-height: 1; z-index: 2;
  }
  .focused-indicator.has-badge {
    right: 14px;
  }

  .drag-handle {
    flex-shrink: 0; width: 8px; cursor: grab;
    color: var(--vscode-disabledForeground, #6b6b6b);
    display: flex; align-items: center; opacity: 0.4; transition: opacity 0.15s;
  }
  .drag-handle:hover { opacity: 1; }
  .drag-handle:active { cursor: grabbing; }
  .drag-handle svg { width: 6px; height: 10px; }

  .card-header { display: flex; align-items: flex-start; gap: 6px; margin-bottom: 6px; }
  .category-badge {
    flex-shrink: 0; width: 22px; height: 22px;
    display: flex; align-items: center; justify-content: center;
    background: var(--category-color); border-radius: 4px; opacity: 0.9;
  }
  .category-icon { font-size: 12px; filter: grayscale(0.2); }
  .title-wrap { position: relative; flex: 1; min-width: 0; }
  .compact-title-wrap { display: flex; }
  .title-btn {
    font-size: 11px; font-weight: 600; color: var(--vscode-foreground, #cccccc); line-height: 1.3;
    flex: 1; word-break: break-word; text-align: left;
    background: none; border: none; cursor: pointer; padding: 0; font-family: inherit;
  }
  .title-btn:hover { color: var(--vscode-textLink-foreground, #3794ff); }

  /* ---- Open-in dropdown menu ---- */
  .open-menu {
    position: absolute; top: 100%; left: 0; z-index: 60;
    margin-top: 4px; min-width: 170px;
    background: var(--vscode-menu-background, #252526);
    border: 1px solid var(--vscode-menu-border, #454545);
    border-radius: 6px; padding: 4px 0;
    box-shadow: 0 4px 14px rgba(0,0,0,0.35);
  }
  .open-menu-item {
    display: flex; align-items: center; gap: 8px;
    width: 100%; padding: 6px 12px;
    font-size: 11px; font-family: inherit;
    color: var(--vscode-menu-foreground, #cccccc);
    background: none; border: none; cursor: pointer;
    text-align: left; white-space: nowrap;
  }
  .open-menu-item:hover {
    background: var(--vscode-menu-selectionBackground, #094771);
    color: var(--vscode-menu-selectionForeground, #ffffff);
  }
  .open-menu-item svg { width: 14px; height: 14px; flex-shrink: 0; }

  .description {
    font-size: 10px; color: var(--vscode-descriptionForeground, #8c8c8c);
    margin-bottom: 6px; line-height: 1.4; cursor: pointer;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  }
  .description.expanded { -webkit-line-clamp: unset; }

  .last-message {
    background: var(--vscode-textBlockQuote-background, #2a2a2a);
    border-radius: 4px; padding: 5px 7px; margin-bottom: 6px; font-size: 10px;
    display: flex; flex-direction: row; align-items: baseline; gap: 4px; cursor: pointer;
  }
  .last-message .message-text {
    color: var(--vscode-foreground, #cccccc);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    flex: 1; min-width: 0;
  }
  .last-message.expanded .message-text { white-space: pre-wrap; overflow: visible; }
  .message-label { color: var(--vscode-descriptionForeground, #8c8c8c); font-size: 10px; font-weight: 600; flex-shrink: 0; }

  /* Git branch + agents on same row (#10) */
  .meta-row { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; min-height: 24px; }
  .git-branch {
    display: inline-flex; align-items: center; gap: 3px;
    font-size: 10px; color: var(--vscode-textLink-foreground, #3794ff);
    background: none; border: none; cursor: pointer; padding: 0;
    font-family: inherit; white-space: nowrap;
  }
  .git-branch:hover { text-decoration: underline; }
  .git-icon { width: 12px; height: 12px; opacity: 0.8; }
  .branch-name { font-family: 'SF Mono', Menlo, Monaco, 'Courier New', monospace; font-size: 9px; }
  .agents-row { display: flex; margin-left: auto; }
  .last-activity {
    margin-left: auto; flex-shrink: 0; white-space: nowrap;
    font-size: 10px; color: var(--vscode-descriptionForeground, #8c8c8c);
    font-variant-numeric: tabular-nums;
  }
  .last-activity + .agents-row { margin-left: 0; }
  .fork-pill {
    display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0;
    font-size: 10px; line-height: 14px; white-space: nowrap;
    color: var(--vscode-descriptionForeground, #8c8c8c);
    border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.35));
    border-radius: 7px; padding: 0 5px;
    font-family: 'SF Mono', Menlo, Monaco, 'Courier New', monospace; font-weight: 600;
  }
  .fork-icon { width: 10px; height: 10px; flex-shrink: 0; }

  .action-btn {
    display: flex; align-items: center; justify-content: center; gap: 6px; width: 100%;
    padding: 6px 10px; background: var(--vscode-button-background, #0e639c);
    color: var(--vscode-button-foreground, #ffffff); border: none; border-radius: 4px;
    font-size: 10px; font-weight: 500; cursor: pointer; transition: background-color 0.15s; margin-bottom: 6px;
  }
  .action-btn:hover { background: var(--vscode-button-hoverBackground, #1177bb); }
  .action-btn svg { width: 13px; height: 13px; }

  .icon-badge {
    flex-shrink: 0; width: 22px; height: 22px;
    border-radius: 4px; overflow: hidden;
  }
  .icon-badge img { width: 100%; height: 100%; object-fit: cover; }

  /* Hover popup for thumbnails */
  .thumb-hover-trigger { position: relative; }
  .thumb-hover-popup {
    display: none; position: absolute; z-index: 50;
    top: 100%; left: 50%; transform: translateX(-50%);
    margin-top: 6px; width: 120px; height: 120px;
    border-radius: 6px; overflow: hidden;
    border: 1px solid var(--vscode-panel-border, #404040);
    box-shadow: 0 4px 16px rgba(0,0,0,0.4);
    background: var(--vscode-editor-background, #1e1e1e);
  }
  .thumb-hover-popup img { width: 100%; height: 100%; object-fit: cover; }
  .thumb-hover-trigger:hover .thumb-hover-popup { display: block; }

  .compact-thumb-wrap { flex-shrink: 0; position: relative; }

  .compact-icon-col {
    display: flex; flex-direction: column; align-items: center;
    flex-shrink: 0; gap: 1px;
  }

  /* ---- Compact card ---- */
  .task-card.compact {
    display: flex; align-items: center; gap: 6px;
    padding: 5px 8px; margin-bottom: 4px; border-radius: 6px;
    border-left-width: 2px; min-height: 30px;
  }
  .compact-thumb { width: 20px; height: 20px; border-radius: 3px; object-fit: cover; flex-shrink: 0; }
  .compact-badge {
    width: 20px; height: 20px; border-radius: 3px; flex-shrink: 0;
    display: flex; align-items: center; justify-content: center; font-size: 10px;
  }
  .compact-title-btn {
    flex: 1; font-size: 10px; font-weight: 500; min-width: 0;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    color: var(--vscode-foreground, #cccccc); text-align: left;
    background: none; border: none; cursor: pointer; padding: 0; font-family: inherit;
  }
  .compact-title-btn:hover { color: var(--vscode-textLink-foreground, #3794ff); }
  .compact-agents { display: flex; flex-shrink: 0; }

  .error-badge-inline {
    width: 14px; height: 14px; background: #ef4444; color: white;
    border-radius: 50%; font-size: 8px; font-weight: bold;
    display: flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .interrupted-badge-inline {
    width: 14px; height: 14px; background: #6b7280; color: white;
    border-radius: 50%; font-size: 8px; font-weight: bold;
    display: flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .question-badge-inline {
    width: 14px; height: 14px; background: #f59e0b; color: white;
    border-radius: 50%; font-size: 8px; font-weight: bold;
    display: flex; align-items: center; justify-content: center; flex-shrink: 0;
  }
  .ratelimit-badge-inline {
    width: 14px; height: 14px; background: #f59e0b; color: white;
    border-radius: 50%; font-size: 7px;
    display: flex; align-items: center; justify-content: center; flex-shrink: 0;
  }

  .eye-icon { flex-shrink: 0; font-size: 11px; line-height: 1; }

  /* Activity timer */
  .activity-timer {
    flex-shrink: 0; font-size: 9px; white-space: nowrap;
    font-family: 'SF Mono', Menlo, Monaco, 'Courier New', monospace;
    color: #22c55e; opacity: 0.9;
  }
  .activity-timer.paused { color: var(--vscode-disabledForeground, #6b6b6b); opacity: 0.6; }
  .activity-timer-inline {
    flex-shrink: 0; font-size: 8px; white-space: nowrap;
    font-family: 'SF Mono', Menlo, Monaco, 'Courier New', monospace;
    color: #22c55e; opacity: 0.9;
  }
  .activity-timer-inline.paused { color: var(--vscode-disabledForeground, #6b6b6b); opacity: 0.6; }

  /* ---- First conversation badge ---- */
  .first-badge {
    flex-shrink: 0;
    font-size: 8px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: var(--vscode-descriptionForeground, #8c8c8c);
    background: var(--vscode-badge-background, #4d4d4d);
    padding: 1px 5px;
    border-radius: 3px;
    white-space: nowrap;
  }

  /* ---- Collapse toggle ---- */
  .collapse-toggle, .done-btn {
    flex-shrink: 0; width: 16px; height: 16px;
    background: none; border: none; cursor: pointer; padding: 0;
    color: var(--vscode-disabledForeground, #6b6b6b);
    opacity: 0; transition: opacity 0.15s;
    display: flex; align-items: center; justify-content: center;
  }
  .collapse-toggle svg, .done-btn svg { width: 12px; height: 12px; }

  .star-btn {
    flex-shrink: 0;
    width: 16px;
    height: 16px;
    background: none;
    border: none;
    cursor: pointer;
    padding: 0;
    color: var(--vscode-disabledForeground, #6b6b6b);
    opacity: 0;
    transition: opacity 0.15s, color 0.15s;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .star-btn svg { width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-width: 1.3; stroke-linejoin: round; }
  .task-card:hover .star-btn { opacity: 0.6; }
  .star-btn:hover, .star-btn:focus-visible { opacity: 1 !important; color: #eab308; }
  .star-btn.starred { opacity: 1; color: #eab308; }
  .star-btn.starred svg { fill: currentColor; }
  .star-btn.paused { opacity: 1; color: #06b6d4; }
  .star-btn.paused:hover, .star-btn.paused:focus-visible { color: #06b6d4; }
  .star-btn.paused svg { fill: currentColor; stroke: none; }
  .star-btn.almost-done { opacity: 1; color: #ff2d2d; }
  .star-btn.almost-done:hover, .star-btn.almost-done:focus-visible { color: #ff2d2d; }
  .star-btn.almost-done svg { width: 16px; height: 16px; }
  .narrow-star { color: #eab308; font-size: 10px; line-height: 1; text-align: center; }
  .narrow-star.paused { color: #06b6d4; display: flex; justify-content: center; }
  .narrow-star.paused svg { width: 10px; height: 10px; fill: currentColor; }
  .narrow-star.almost-done { color: #ff2d2d; display: flex; justify-content: center; }
  .narrow-star.almost-done svg { width: 13px; height: 13px; }
  .task-card:hover .collapse-toggle { opacity: 0.6; }
  .collapse-toggle:hover { opacity: 1 !important; color: var(--vscode-foreground, #cccccc); }
  .task-card:hover .done-btn { opacity: 0.6; }
  .done-btn:hover, .done-btn:focus-visible { opacity: 1 !important; color: #10b981; }

  /* ---- Narrow card (column-collapsed view) ---- */
  .task-card.narrow-card {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 5px 4px;
    margin-bottom: 3px;
    border-radius: 5px;
    border-left-width: 2px;
    min-height: 34px;
  }
  .task-card.narrow-card .narrow-drag {
    position: absolute;
    inset: 0;
    width: auto;
    opacity: 0;
    z-index: 1;
    cursor: grab;
  }
  .task-card.narrow-card .narrow-drag:active { cursor: grabbing; }
  .narrow-icon {
    width: 24px; height: 24px;
    border-radius: 4px;
    object-fit: cover;
  }
  .narrow-cat {
    width: 24px; height: 24px;
    border-radius: 4px;
    display: flex; align-items: center; justify-content: center;
    font-size: 12px;
  }
  .narrow-status-badge {
    position: absolute;
    top: -3px; right: -3px;
    width: 13px; height: 13px;
    border-radius: 50%;
    font-size: 7px; font-weight: bold;
    display: flex; align-items: center; justify-content: center;
    color: white; z-index: 2;
  }
  .narrow-badge-error { background: #ef4444; }
  .narrow-badge-ratelimit { background: #f59e0b; font-size: 6px; }
  .narrow-badge-interrupted { background: #6b7280; }
  .narrow-badge-question { background: #f59e0b; }
  .narrow-dot {
    position: absolute;
    bottom: 2px;
    width: 5px; height: 5px;
    border-radius: 50%;
  }
  .narrow-focused-eyes {
    position: absolute;
    bottom: -2px; right: -4px;
    font-size: 10px; line-height: 1;
    z-index: 3;
  }
  .narrow-dot-active {
    left: 6px;
    background: #10b981;
    animation: count-pulse 2s ease-in-out infinite;
  }
  @keyframes count-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.4; }
  }

  /* ---- Sidechain activity dots ---- */
  .sidechain-dots { display: flex; align-items: center; gap: 3px; }
  .sidechain-dots.compact { flex-shrink: 0; }
  .sc-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }
  .sc-dot-idle      { background: #6b7280; }
  .sc-dot-completed { background: #10b981; }
  .sc-dot-failed    { background: #ef4444; }
  .sc-dot-running   { background: #f59e0b; animation: count-pulse 2s ease-in-out infinite; }

  /* Narrow view: single summary sidechain dot */
  .narrow-dot-sc {
    right: 6px;
  }
  .narrow-sc-idle      { background: #6b7280; }
  .narrow-sc-completed { background: #10b981; }
  .narrow-sc-failed    { background: #ef4444; }
  .narrow-sc-running   { background: #f59e0b; animation: count-pulse 2s ease-in-out infinite; }

</style>
