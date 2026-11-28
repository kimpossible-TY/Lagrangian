## ADDED Requirements

### Requirement: Searchable native document library
The native Home SHALL use a resizable 760×620 default window with minimum size 520×440, hidden title, transparent titlebar and no titlebar separator. A 56pt header below the content layout guide SHALL contain left-aligned 32×30 branding and 17pt semibold Lagrangian, standard plus/project-add and Settings buttons, and no appearance control. A full-width scroll view SHALL contain a centered column of at most 880pt with 24pt padding (20pt compact). Banners SHALL NOT resize the window.

#### Scenario: Discover and search documents
- **WHEN** Home opens and the user types a title query
- **THEN** Home displays `내 문서` in 22pt semibold, a muted monospaced-digit total N or filtered M / N and an NSSearchField of at most 320pt
- **AND** filtering is immediate and announced, search has a clear button and no launch autofocus
- **AND** empty inventory offers primary project-add while a nonempty inventory with zero matches shows `검색 결과가 없습니다.` and search-clear

#### Scenario: Resize the library
- **WHEN** the user resizes Home between minimum and wide dimensions
- **THEN** the header clears traffic lights, the library scrolls at the window trailing edge and the centered column retains its maximum width
- **AND** status banners leave the window frame unchanged

### Requirement: Stable accessible document cards
Home SHALL retain cards by profile ID with 12pt spacing, 14pt concentric radius, panel fill, rule border and subtle shadow. Cards SHALL have a separate 2.5pt active accent and native keyboard focus ring. Primary open and 40×40 overflow SHALL be sibling controls without nested interactive elements.

#### Scenario: Identify duplicate names and status
- **WHEN** profiles share an exact name or their service status changes
- **THEN** titles wrap to three lines with name/entry tooltips and duplicate names alone show folder/entry disambiguation
- **AND** running uses filled circle/accent at least 4.5:1 on panel, stopped hollow square/secondary ink, preparing hollow circle/secondary ink and error filled warning triangle/error

#### Scenario: Open or inspect a non-active card
- **WHEN** a user opens a card or its overflow/context menu
- **THEN** the primary accessibility label includes name, status and 열기, and overflow includes the name and 작업 메뉴
- **AND** primary opens that Profile, overflow and right-click share exactly the same explicit Profile-scoped menu
- **AND** overflow highlights its 8pt radius border while open and restores focus after close or Escape

#### Scenario: Invoke project actions
- **WHEN** the user chooses a card menu action
- **THEN** native reader, permitted running web viewer, offline documents, start/stop, running-only restart, copy, editor consent/disconnect, project Settings and exact logs act on that card's Profile
- **AND** copy is enabled for every valid Profile, uses the isolated pasteboard when applicable, shows `미리보기 주소를 복사했습니다` for two seconds and posts a VoiceOver announcement
- **AND** conflicting card mutations are serialized through existing session policy

#### Scenario: Open saved documents from an unrelated card
- **WHEN** a non-active card's `오프라인 문서 열기` action is invoked
- **THEN** the offline library lists that card's profile/target namespace and enables its actual saved-document menu entry after listing completes
- **AND** opening the entry restores its saved snapshot without changing active project selection, resolving a service or entering live Read
- **AND** another profile's empty namespace cannot list or open the previous profile's saved documents
- **AND** offscreen operation preserves prohibited activation and zero visible windows

### Requirement: Library keyboard and status continuity
Home SHALL support Tab/Shift-Tab through header, search, visible card controls and refresh; up/down SHALL move between cards without opening, left/right SHALL switch primary/overflow, Return/Space SHALL activate focus, Command-O SHALL open focused or active, Command-F SHALL focus search, and Command-R SHALL refresh. Escape SHALL clear nonempty search or focus the list when empty. Existing Command-0/comma/W/Q, public selectors, status item identity and isolation contracts SHALL remain supported.

#### Scenario: Refresh while navigating
- **WHEN** the user invokes `상태 새로고침` while a card is focused and the library is scrolled
- **THEN** the control temporarily disables with `상태 확인 중…`, all project PIDs are checked off the main thread and session status is refreshed
- **AND** existing card views, focus and scroll position remain stable

#### Scenario: Report preparation or project failure
- **WHEN** loading settings, applying settings, preparing documents or reporting failure
- **THEN** Home shows controlled Korean progress or error copy without raw URLs, root paths or English diagnostics
- **AND** a project failure shows `「<이름>」 작업을 완료하지 못했습니다. 로그를 확인해 주세요.`, a 3pt error border and the failed project's exact log action; a global failure has safe fallback text
- **AND** Reduced Motion hides spinning animation while static ellipsis remains

### Requirement: Unified scrollable native settings
Settings SHALL open from its button or Command-comma even with no active Profile. Its window SHALL be no wider than 580pt. A fixed Settings/Close header and Save/Close footer SHALL surround a scrollable body bounded to a 520×440 parent. App settings, project settings and collapsible service status SHALL be visually separated.

#### Scenario: Change app settings without a project
- **WHEN** no profiles exist and the user opens Settings and changes 화면 모드
- **THEN** system/light/dark applies immediately across Home, Settings and open Reader/offline window chrome, persists in injectable UserDefaults key `LagrangianAppearanceMode`, and remains after Escape
- **AND** isolated instances use an isolated defaults domain and disable login-at-start
- **AND** profiles.json schema v1 and file bytes remain unchanged, and project inputs are disabled with clear Korean empty text

#### Scenario: Save or discard project settings
- **WHEN** the user selects a project and edits name, root, entry, fonts, packages, port or publicURL
- **THEN** the existing root browser, validation, asynchronous save and failure recovery remain available
- **AND** Close or Escape discards unsaved project edits without reverting immediate app settings
- **AND** service disclosure exposes running/total counts, last check time, settings-file reveal and the usage/update/recovery guide
