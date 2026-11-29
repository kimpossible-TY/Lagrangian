## ADDED Requirements

### Requirement: Searchable native document library
Native Home SHALL present a resizable, searchable document library with a traffic-light-safe header, centered content, full-width scrolling and stable window geometry during feedback.

#### Scenario: Present the library shell
- **WHEN** Home opens
- **THEN** its default size is 760×620, its minimum size is 520×440, and its hidden title, transparent titlebar and absent titlebar separator leave the 56pt header below the content layout guide
- **AND** the header contains 32×30 branding, 17pt semibold Lagrangian, project-add and Settings controls, with no appearance control
- **AND** the full-width scroll view contains a centered column of at most 880pt with 24pt padding, reduced to 20pt below 600pt content width

#### Scenario: Discover and search documents
- **WHEN** Home opens and the user types a title query
- **THEN** Home displays `내 문서` in 22pt semibold, a muted monospaced-digit total N or filtered M / N and an NSSearchField
- **AND** the count follows the heading's intrinsic width with an 8pt gap; search is 320pt wide alongside the heading above 580pt Home width and fills the column below the heading at widths of 580pt or less
- **AND** filtering is immediate and announced, search has a clear button and no launch autofocus
- **AND** empty inventory offers primary project-add while a nonempty inventory with zero matches shows `검색 결과가 없습니다.` and search-clear

#### Scenario: Resize the library
- **WHEN** the user resizes Home between minimum and wide dimensions
- **THEN** the header clears traffic lights, the library scrolls at the window trailing edge and the centered column retains its maximum width
- **AND** status banners leave the window frame unchanged

#### Scenario: Refine Home feedback and alignment
- **WHEN** Home lays out its library at any supported width
- **THEN** header branding/actions align to the content column, and `상태 새로고침` is a left-aligned underlined accent link below the cards
- **AND** banners use rounded panel fill and a rule border, measure wrapped text with 16pt insets, place actions below the text and retain a clipped 3pt error stripe
- **AND** cards size to their one-to-three-line title and optional duplicate-name detail instead of a fixed minimum height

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
Home SHALL provide keyboard navigation and stable focus/scroll during asynchronous refresh. Existing Command-0/comma/W/Q, public selectors, status item identity and isolation contracts SHALL remain supported.

#### Scenario: Navigate the library by keyboard
- **WHEN** the user navigates Home without a pointer
- **THEN** Tab/Shift-Tab traverses header, search, visible card controls and refresh; up/down moves between cards without opening and left/right switches primary/overflow
- **AND** Return/Space activates focus, Command-O opens focused or active, Command-F focuses search and Command-R refreshes
- **AND** Escape clears nonempty search or focuses the list when empty

#### Scenario: Refresh while navigating
- **WHEN** the user invokes `상태 새로고침` while a card is focused and the library is scrolled
- **THEN** the control temporarily disables with `상태 확인 중…`, all project PIDs are checked off the main thread and session status is refreshed
- **AND** existing card views, focus and scroll position remain stable

#### Scenario: Report preparation or project failure
- **WHEN** loading settings, applying settings, preparing documents or reporting failure
- **THEN** Home shows controlled Korean progress or error copy without raw URLs, root paths or English diagnostics
- **AND** a project failure shows `「<이름>」 작업을 완료하지 못했습니다. 로그를 확인해 주세요.`, a 3pt error stripe and the failed project's exact log action; a global failure has safe fallback text
- **AND** Reduced Motion hides spinning animation while static ellipsis remains

### Requirement: Orbital Dial settings trigger
Native Home SHALL expose a non-gear Orbital Dial Settings button with accessible label and tooltip `설정`, preserving the existing Settings action and Command-comma shortcut.

#### Scenario: Open App Settings from Home
- **WHEN** the user activates the header Orbital Dial or `⌘,`
- **THEN** App Settings opens even without an active Profile
- **AND** the icon-only 36×36pt button renders the shared dial at 20pt using current ink/accent colors, updating on appearance and accessibility display changes

### Requirement: Separate scrollable App Settings
App Settings SHALL separate immediate app preferences from project editing. It SHALL provide top-origin scrolling, a single `닫기` action, collapsible service status and cards that react to appearance and accessibility contrast changes.

#### Scenario: Inspect App Settings
- **WHEN** App Settings opens
- **THEN** a fixed `설정` header contains the single `닫기` button, with Escape dismissal and no Save footer or project fields
- **AND** the 440×460pt default sheet has a 400×360pt minimum and a flipped document view starting at the top
- **AND** `화면 설정`, `앱 동작` and `서비스 상태` occupy separate cards; the initially collapsed service disclosure uses a right/down chevron
- **AND** expanded service details expose running/total counts, last check time, settings-file reveal and the usage/update/recovery guide
- **AND** both Settings sheets invalidate card drawing on effective appearance changes, accessibility display-option changes and explicit appearance refresh

#### Scenario: Change app settings without a project
- **WHEN** no profiles exist and the user opens Settings and changes 화면 모드
- **THEN** system/light/dark applies immediately across Home, Settings and open Reader/offline window chrome, persists in injectable UserDefaults key `LagrangianAppearanceMode`, and remains after Escape
- **AND** isolated instances use an isolated defaults domain and disable login-at-start
- **AND** profiles.json schema v1 and file bytes remain unchanged; App Settings remains usable without exposing project inputs

#### Scenario: Apply login preferences
- **WHEN** a non-isolated user changes login-at-start
- **THEN** the existing asynchronous preference operation applies without a separate Settings Save action

### Requirement: Separate scrollable Project Settings
Project Settings SHALL open for the card's Profile through `⋯ → 프로젝트 설정…`. It SHALL retain project switching, seven-field editing, validation and recovery in a top-origin scrollable sheet with fixed `취소`/`설정 저장` actions and immediately visible Settings-local save errors.

#### Scenario: Edit project settings
- **WHEN** the user opens a card's Project Settings
- **THEN** the 540×560pt default sheet has a 460×440pt minimum, a fixed project-switcher header and a flipped document view starting at the top
- **AND** `기본 정보` groups name/root/entry, with `찾아보기…` inline beside root; `고급 및 로컬 서버` groups fonts/packages and two columns for port/HTTPS URL
- **AND** the footer keeps `취소` and `설정 저장` visible outside the scroll view

#### Scenario: Switch projects while editing
- **WHEN** the user switches the Project Settings picker with valid or invalid unsaved edits
- **THEN** all seven drafts are discarded without validation, persisted target fields reload, and the prior profile is unchanged
- **AND** failed selection persistence restores the prior picker/fields; H4 retains an existing failed project's banner/detail/card/log attribution across successful selection alone

#### Scenario: Save or discard project settings
- **WHEN** the user selects a project and edits name, root, entry, fonts, packages, port or publicURL
- **THEN** the existing root browser, validation, asynchronous save and failure recovery remain available
- **AND** `취소` or Escape discards unsaved project edits without reverting immediate app settings; successful `설정 저장` closes the sheet

#### Scenario: Surface Save-only errors immediately
- **WHEN** `설정 저장` fails synchronous field collection or asynchronous validation/persistence
- **THEN** the sheet remains open, applies error color, completes layout and scrolls `settings.status` into the visible viewport immediately
- **AND** this Save-only error remains in Settings without publishing a new Home session failure; entering Save clears retained Home failure attribution without rewriting the controller snapshot

#### Scenario: Attribute a Read validation failure
- **WHEN** Read saves edited fields through `saveProfile(readAfterSaving: true)` and validation fails
- **THEN** the active Profile receives the Home detail/banner/failed card/log target, replacing any foreign retained failure before service/storage mutation
- **AND** the prior failed card returns to its observed running/stopped state; the Settings-local Save-only exception does not apply
