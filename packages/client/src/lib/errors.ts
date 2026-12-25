import type { TFunction } from "i18next";
import { ApiError } from "../api/http";
import type { AuthConfig, OrgStanding } from "../api/types";
import { widgetWaitOf, widgetWaitText } from "../dashboards/lib";
import { billingHoldOf } from "./billing";
import {
  ACCOUNT_NOT_LINKED,
  answerWithin,
  EARLY_ACCESS_OTHER_EMAIL,
  isGone,
  noAnswer,
  type SendFailure,
  sendFailureOf,
  sendWaits,
  serverUnreachable,
  sessionEnded,
} from "./error-checks";
import { MAX_UPLOAD_MB } from "./files";
import { joinNames, lowerFirst } from "./format";
import { agentGrammar } from "./grammar";
import { limitRefusalText } from "./limits";
import { providerOf } from "./providers";
import { endSentence } from "./text";

/** No sign-in in the last 10 minutes, which adding a password takes. */
export const REAUTH_SIGN_IN = "reauth.sign_in";
/** No password, or a wrong one, where it proves it's the person (deleting on a server that sends no email). */
export const REAUTH_PASSWORD = "reauth.password";

/**
 * Server error codes the app says in the person's language (the server's own message is English). Anything else
 * takes `untranslatedText`; a guard test (`error-words.test.ts`) fails on a new code that isn't here or on its list.
 */
const KNOWN = {
  // Live voice with GPT-Live (ADR doug-0006).
  "live_voice.off": "liveVoice.errors.off",
  "live_voice.key_invalid": "liveVoice.errors.keyInvalid",
  "live_voice.no_access": "liveVoice.errors.noAccess",
  "live_voice.unchecked": "liveVoice.errors.unchecked",
  "live_voice.unavailable": "liveVoice.errors.unavailable",
  "live_voice.busy": "liveVoice.errors.busy",
  "live_voice.refused": "liveVoice.errors.refused",
  "live_voice.too_many": "liveVoice.errors.tooMany",
  "live_voice.no_words": "liveVoice.errors.noWords",
  "live_voice.not_host": "liveVoice.errors.notHost",
  "live_voice.no_credits": "liveVoice.errors.noCredits",
  "live_voice.month_limit": "liveVoice.errors.monthLimit",
  "live_voice.update_app": "liveVoice.errors.updateApp",
  "live_voice.no_house": "liveVoice.errors.noHouse",
  "live_voice.no_gemini": "liveVoice.errors.noGemini",
  "live_voice.no_gemini_key": "liveVoice.errors.noGeminiKey",
  "live_voice.gemini_app": "liveVoice.errors.geminiApp",
  "house_ai.unavailable": "houseAi.unavailable",
  "fixed_ip.unavailable": "fixedIp.unavailable",
  "live_voice.bad_limit": "liveVoice.errors.badLimit",
  "live_voice.agent_forbidden": "liveVoice.errors.agentForbidden",
  "live_room.ended": "liveVoice.errors.ended",
  "live_room.bad_audio": "liveVoice.errors.badAudio",
  "live_room.not_in": "liveVoice.errors.notIn",
  "live_room.too_many_agents": "liveVoice.errors.tooManyAgents",
  // A new-password link an owner can't make (ADR 0158).
  "password_link.email": "errors.passwordLink.email",
  "password_link.server_owner": "errors.passwordLink.serverOwner",
  "password_link.other_workspace": "errors.passwordLink.otherWorkspace",
  "webhook.github_no_access": "errors.webhook.githubNoAccess",
  "webhook.github_failed": "errors.webhook.githubFailed",
  "webhook.invalid_secret": "errors.webhook.invalidSecret",
  "webhook.invalid_repo": "errors.webhook.invalidRepo",
  "github_event.answered": "errors.githubEvent.answered",
  "github_event.not_found": "errors.said.gone",
  "github_event.agent_not_here": "errors.routine.agentNotInChannel",
  "channel.post_denied": "channel.perms.readOnlyComposer",
  // "Nova sessão" in a conversation one may only read (docs/adr/doug-0056-conversation-sessions.md).
  "session.not_allowed": "places.session.notAllowed",
  "channel.permission_forbidden": "channel.perms.forbidden",
  "agent.handle_taken": "newAgent.errors.handleTaken",
  "agent.right_hand_permanent": "errors.rightHand.permanent",
  "agent.not_owner": "errors.agent.ownerOrAdmin",
  "usage_queue.cancel_forbidden": "errors.agent.ownerOrAdmin",
  "agent.details_hidden": "errors.agent.detailsHidden",
  "brain.not_allowed": "errors.agent.brainNotAllowed",
  "brain.model_unavailable": "errors.routine.modelUnavailable",
  "brain.invalid_key": "errors.routine.invalidKey",
  "brain.fallback_system_mode": "agentFallback.errSystemMode",
  "brain.fallback_duplicate": "agentFallback.errDuplicate",
  "brain.fallback_limit": "agentFallback.errLimit",
  "action.not_allowed": "errors.agent.undoForbidden",
  "action.skills_admins": "errors.agent.undoSkillsAdmins",
  "account.not_owner": "errors.account.notOwner",
  "channel.members_forbidden": "errors.channel.membersForbidden",
  "channel_lead.invalid_mode": "errors.channel.invalidLeadMode",
  "agent_proposal.not_requester": "errors.agentProposal.notRequester",
  "proposal.not_requester": "errors.agentProposal.notRequester",
  "agent_proposal.decided": "errors.agentProposal.decided",
  "approval.always_unavailable": "errors.approval.alwaysUnavailable",
  "approval.not_editable": "errors.approval.notEditable",
  "approval.edits_on_refuse": "errors.approval.editsOnRefuse",
  "approval.field_not_editable": "errors.approval.fieldNotEditable",
  "approval.edit_invalid": "errors.approval.editInvalid",
  "approval.body_required": "errors.approval.bodyRequired",
  "approval.subject_required": "errors.approval.subjectRequired",
  "approval.subject_one_line": "errors.approval.subjectOneLine",
  "approval.text_too_long": "errors.approval.textTooLong",
  "approval.bcc_too_many": "errors.approval.bccTooMany",
  "approval.bcc_invalid": "errors.approval.bccInvalid",
  "approval.recipient_not_allowed": "errors.approval.recipientNotAllowed",
  "approval.from_not_allowed": "errors.approval.fromNotAllowed",
  "agent_proposal.expired": "errors.agentProposal.expired",
  "team_proposal.decided": "errors.agentProposal.decided",
  "team_proposal.expired": "errors.agentProposal.expired",
  "team_proposal.undo_expired": "errors.teamProposal.undoExpired",
  // The Doug team and its brand step (docs/adr/doug-0030-time-doug.md).
  "doug_team.made": "errors.dougTeam.made",
  "doug_team.away": "errors.dougTeam.away",
  "doug_team.none": "errors.dougTeam.none",
  "doug_team.unknown": "errors.dougTeam.unknown",
  "doug_team.unavailable": "errors.dougTeam.unavailable",
  "doug_team.own_path": "errors.dougTeam.ownPath",
  "onboarding.brand_pending": "errors.brand.pending",
  "brand.company_required": "errors.brand.companyRequired",
  "brand.tone_required": "errors.brand.toneRequired",
  "brand.unknown_tone": "errors.brand.unknownTone",
  "brand.invalid_link": "errors.brand.invalidLink",
  "brand.invalid_instagram": "errors.brand.invalidInstagram",
  "brand.file_missing": "errors.brand.fileMissing",
  "agent_proposal.routine_made": "errors.agentProposal.routineMade",
  "agent_proposal.no_routine": "errors.agentProposal.noRoutine",
  "composio.relay_unreachable": "errors.mail.relayUnreachable",
  "mail.account_not_found": "errors.mail.accountNotFound",
  "mail.from_not_mailbox": "errors.mail.fromNotMailbox",
  "mail.owner_only": "errors.mail.ownerOnly",
  send_without_recipients: "mail.agent.saveError.send_without_recipients",
  "artifact.file_too_large": "errors.artifact.fileTooLarge",
  "artifact.not_versioned": "errors.artifact.notVersioned",
  "artifact.file_required": "errors.artifact.fileRequired",
  "artifact.file_name_required": "errors.artifact.fileNameRequired",
  "artifact.not_found": "errors.artifact.notFound",
  "artifact.delete_forbidden": "errors.artifact.deleteForbidden",
  "artifact.restore_forbidden": "errors.artifact.restoreForbidden",
  "artifact.version_not_found": "errors.artifact.versionNotFound",
  "artifact.format_unavailable": "errors.artifact.formatUnavailable",
  "artifact.sharing_open": "errors.artifact.sharingOpen",
  "artifact.sharing_forbidden": "errors.artifact.sharingForbidden",
  "artifact.sharing_empty": "errors.artifact.sharingEmpty",
  "artifact.time_zone": "errors.artifact.timeZone",
  "artifact.sharing_too_many": "errors.artifact.sharingTooMany",
  "artifact.not_in_drive": "errors.artifact.notInDrive",
  "drive.folder_exists": "errors.drive.folderExists",
  "drive.folder_not_found": "errors.drive.folderNotFound",
  "drive.folder_cycle": "errors.drive.folderCycle",
  "drive.folder_too_deep": "errors.drive.folderTooDeep",
  "drive.folders_full": "errors.drive.foldersFull",
  "drive.folder_name": "errors.drive.folderName",
  // Boards (docs/adr/doug-0050-boards.md).
  "kanban.name": "errors.kanban.name",
  "kanban.due": "errors.kanban.due",
  "kanban.limit": "errors.kanban.limit",
  "kanban.list": "errors.kanban.list",
  "kanban.comment": "errors.kanban.comment",
  "kanban.not_found": "errors.kanban.notFound",
  // Live files (ADR 0196): a change to a file that is read-only now (in the trash, its workspace closing), a picture
  // over the size a file takes or that is no picture, a file past what it may hold, a whole new content sent for one
  // (it changes only in place).
  "live.read_only": "errors.live.readOnly",
  "live.too_large": "errors.live.tooLarge",
  "live.asset_too_large": "errors.live.assetTooLarge",
  "live.asset_type": "errors.live.assetType",
  "artifact.live_only": "errors.live.liveOnly",
  // Uploaded Office files (ADR 0198): damaged, past what the server reads, of a kind only downloaded, locked with a
  // password, or past what a live file holds.
  "office.unreadable": "errors.office.unreadable",
  "office.too_large": "errors.office.tooLarge",
  "office.unsupported": "errors.office.unsupported",
  "office.encrypted": "errors.office.encrypted",
  "office.too_large_to_edit": "errors.office.tooLargeToEdit",
  "machine.forbidden": "errors.machine.forbidden",
  "device.forbidden": "errors.machine.forbidden",
  "device.link_not_found": "errors.machine.pairingInvalid",
  "device.not_link_maker": "errors.device.notLinkMaker",
  "device.widen_forbidden": "errors.device.widenForbidden",
  "device.spill_owner_only": "errors.device.spillOwnerOnly",
  "device.share_owner_only": "errors.device.shareOwnerOnly",
  "device.share_connected_only": "errors.device.shareConnectedOnly",
  "device.not_home": "errors.device.notHome",
  "machine.not_found": "errors.machine.notFound",
  "machine_link.same_workspace": "crossMachine.sameWorkspace",
  "machine.name_required": "errors.machine.nameRequired",
  "account.method_unsupported": "errors.machine.accountMethodUnsupported",
  "machine.pairing_invalid": "errors.machine.pairingInvalid",
  "machine.pairing_off": "errors.machine.pairingOff",
  "machine.target_offline": "errors.machine.targetOffline",
  "machine.target_not_found": "errors.machine.targetNotFound",
  "machine.target_same": "errors.machine.targetSame",
  "machine.target_paused": "errors.machine.targetPaused",
  "machine.pause_past": "errors.machine.pausePast",
  "machine.not_owner": "errors.machine.notOwner",
  "machine.ask_self": "errors.machine.askSelf",
  "admin_ask.self": "errors.machine.adminAskSelf",
  // Reporting and blocking (docs/adr/doug-0120-report-and-block.md).
  "block.dm": "safety.blockedDm",
  "block.self": "safety.blockSelf",
  "report.own": "safety.ownMessage",
  // A computer that can't take the request now (`MachineOfflineError`, `MachinePausedError`: `name`), or its own
  // refusal (`MachineRequestError`, as `machine.<code>`).
  "machine.offline": "errors.machine.offline",
  "machine.paused": "errors.machine.paused",
  "machine.timeout": "errors.machine.timeout",
  "machine.mcp_invalid": "errors.machine.mcpInvalid",
  "machine.exec_disabled": "errors.mission.execDisabled",
  budget_exceeded: "agentPage.activity.errors.budget_exceeded",
  usage_cap: "agentPage.activity.errors.usage_cap",
  "guardrails.forbidden": "governance.errors.forbidden",
  "aiGov.forbidden": "aiGov.errors.forbidden",
  "aiGov.neverAskReasonRequired": "aiGov.errors.neverAskReasonRequired",
  "aiGov.reviewOpen": "aiGov.errors.reviewOpen",
  "aiGov.reviewClosed": "aiGov.errors.reviewClosed",
  "aiGov.reviewUndecided": "aiGov.errors.reviewUndecided",
  "aiGov.cutElsewhere": "aiGov.errors.cutElsewhere",
  "aiGov.denyNotCuttable": "aiGov.errors.denyNotCuttable",
  "aiGov.unanswered": "aiGov.errors.unanswered",
  "guardrails.agent_pause_forbidden": "governance.errors.agentPauseForbidden",
  "guardrails.invalid": "governance.errors.invalid",
  "agent_group.not_found": "errors.agentGroup.notFound",
  "agent_group.ambiguous": "errors.agentGroup.ambiguous",
  "agent_group.too_many": "errors.agentGroup.tooMany",
  "thread.context_not_visible": "errors.thread.contextNotVisible",
  "thread.archived": "errors.thread.archived",
  "thread.has_replies": "errors.thread.hasReplies",
  "thread.range_has_replies": "errors.thread.rangeHasReplies",
  "thread.move_other_channel": "errors.thread.moveOtherChannel",
  "thread.not_allowed": "errors.thread.notAllowed",
  "follow_up.not_yours": "errors.followUp.notYours",
  "thread.range_invalid": "errors.thread.rangeInvalid",
  "thread.range_empty": "errors.thread.rangeEmpty",
  "thread.range_too_long": "errors.thread.rangeTooLong",
  "thread.title_too_long": "errors.thread.titleTooLong",
  "session.title_too_long": "errors.thread.titleTooLong",
  "thread.no_context": "errors.thread.noContext",
  "thread.not_undoable": "errors.thread.notUndoable",
  "mission.not_found": "errors.mission.notFound",
  "mission.not_owner": "errors.mission.notOwner",
  "mission.not_allowed": "errors.mission.notAllowed",
  "mission.not_participant": "errors.mission.notParticipant",
  "mission.agent_unavailable": "errors.mission.agentUnavailable",
  "mission.no_computer": "errors.mission.noComputer",
  "mission.computer_offline": "errors.mission.computerOffline",
  "mission.exec_disabled": "errors.mission.execDisabled",
  "mission.runner_outdated": "errors.mission.runnerOutdated",
  "mission.codex_windows": "errors.mission.codexWindows",
  "mission.exists": "errors.mission.exists",
  "mission.closed": "errors.mission.closed",
  "mission.wrong_status": "errors.mission.wrongStatus",
  "mission.paused": "errors.mission.paused",
  // Apps can't connect to a workspace on hold (`apps/grants.ts`, `apps/oauth.ts`).
  workspace_paused: "errors.org.paused",
  "mission.invalid": "errors.mission.invalid",
  "mission.bad_folder": "errors.mission.badFolder",
  "mission.bad_option": "errors.mission.badOption",
  "mission.decision_taken": "errors.mission.decisionTaken",
  "mission.decision_not_found": "errors.mission.decisionNotFound",
  "mission.review_not_found": "errors.mission.reviewNotFound",
  "mission.review_note_required": "errors.mission.reviewNoteRequired",
  "mission.suggestion_not_found": "errors.mission.suggestionNotFound",
  "mission.is_owner": "errors.mission.isOwner",
  "mission.participant_cannot_see": "errors.mission.cannotSee",
  "mission.not_your_computer": "errors.mission.notYourComputer",
  "mission.needs_computer": "errors.mission.needsComputer",
  "mission.unavailable": "errors.mission.unavailable",
  "mission.machine_changed": "errors.mission.machineChanged",
  "run.not_continuable": "errors.run.notContinuable",
  "run.agent_busy": "errors.run.agentBusy",
  "run.continue_forbidden": "errors.run.continueForbidden",
  "run.not_retryable": "errors.run.notRetryable",
  "run.retry_forbidden": "errors.run.retryForbidden",
  "run.retry_choice_forbidden": "errors.run.retryChoiceForbidden",
  "run.retry_model_unknown": "errors.run.retryModelUnknown",
  "run.retry_account_unknown": "errors.run.retryAccountUnknown",
  "run.retry_no_key": "errors.run.retryNoKey",
  "run.cancel_forbidden": "errors.run.cancelForbidden",
  "run.answer_forbidden": "errors.run.answerForbidden",
  "run.stop_reason_forbidden": "errors.run.stopReasonForbidden",
  "run.not_restartable": "errors.run.notRestartable",
  "run.not_restartable_voice": "errors.run.notRestartableVoice",
  // A routine's MCP event subscriptions (docs/adr/doug-0159-mcp-events.md).
  "mcp_events.agent_cannot_read": "routines.mcpEvents.errors.agentCannotRead",
  "mcp_events.poll_tool_not_read": "routines.mcpEvents.errors.pollToolNotRead",
  "mcp_events.method": "routines.mcpEvents.errors.method",
  "mcp_events.resource_invalid": "routines.mcpEvents.errors.resourceInvalid",
  "mcp_events.filter_invalid": "routines.mcpEvents.errors.filterInvalid",
  "mcp_events.poll_interval": "routines.mcpEvents.errors.pollInterval",
  "mcp_events.too_many": "routines.mcpEvents.errors.tooMany",
  "mcp_events.connection_not_found": "routines.mcpEvents.errors.connectionNotFound",
  "mcp_events.not_mcp_routine": "routines.mcpEvents.errors.notMcpRoutine",
  "routine.too_frequent": "errors.routine.tooFrequent",
  "routine.too_many": "errors.routine.tooMany",
  "routine.creator_cannot_post": "errors.routine.creatorCannotPost",
  "routine.take_over_no_access": "errors.routine.takeOverNoAccess",
  "routine.act_take_over": "errors.routine.actTakeOver",
  "routine.actions_need_approver": "errors.routine.actionsNeedApprover",
  "routine.editor_only": "errors.routine.editorOnly",
  "routine.widget_fixed": "errors.routine.widgetFixed",
  "routine.agent_not_in_channel": "errors.routine.agentNotInChannel",
  "routine.webhook_paused": "errors.routine.webhookPaused",
  "routine.once_in_past": "errors.routine.onceInPast",
  "routine.continue_extra_off": "errors.routine.continueExtraOff",
  "run.continue_extra_off": "errors.routine.continueExtraOff",
  "routine.continue_extra_used_up": "errors.routine.continueExtraUsedUp",
  "run.continue_extra_used_up": "errors.routine.continueExtraUsedUp",
  "wiki.no_access": "errors.wiki.noAccess",
  "wiki.audience_forbidden": "errors.wiki.audienceForbidden",
  "wiki.audience_excludes_you": "errors.wiki.audienceExcludesYou",
  "wiki.audience_wider_than_folder": "errors.wiki.audienceWiderThanFolder",
  "wiki.edit_limited": "errors.wiki.editLimited",
  "wiki.locked": "wiki.lockedHint",
  "wiki.lock_admins_only": "errors.wiki.lockAdminsOnly",
  "wiki.editors_exclude_you": "errors.wiki.editorsExcludeYou",
  "wiki.context_full": "errors.wiki.contextFull",
  "wiki.restore_slug_taken": "errors.wiki.restoreSlugTaken",
  "role.name_required": "errors.role.nameRequired",
  "role.name_long": "errors.role.nameLong",
  "role.too_many": "errors.role.tooMany",
  "role.grant_forbidden": "errors.role.grantForbidden",
  "role.above_you": "errors.role.aboveYou",
  "role.base": "errors.role.base",
  "role.unknown": "errors.role.unknown",
  "role.order_incomplete": "errors.role.orderIncomplete",
  "connector.label_taken": "errors.connector.labelTaken",
  "connector.label_invalid": "errors.connector.labelInvalid",
  "connector.other_account": "errors.connector.otherAccount",
  "connector.account_unknown": "errors.connector.accountUnknown",
  "connector.other_server": "errors.connector.otherServer",
  "connector.gone": "errors.connector.gone",
  "connector.unfinished": "errors.connector.unfinished",
  "connector.unavailable": "errors.connector.unavailable",
  "connector.busy": "errors.connector.busy",
  "whatsapp.no_agent": "errors.connector.whatsappNoAgent",
  "connector.misconfigured": "errors.connector.misconfigured",
  "connector.header_name": "errors.connector.headerName",
  "connector.header_value": "errors.connector.headerValue",
  "connector.header_reserved": "errors.connector.headerReserved",
  "connector.header_twice": "errors.connector.headerTwice",
  "connector.header_and_key": "errors.connector.headerAndKey",
  "connector.headers_too_many": "errors.connector.headersTooMany",
  "connector.headers_with_sign_in": "errors.connector.headersWithSignIn",
  "connector.headers_unreadable": "errors.connector.headersUnreadable",
  // Facts only (the phone shows this one): the web's onboarding says `standing.createUnpaid` beside the way to pay.
  "org.create_unpaid": "standing.createInactive",
  "credentials.plan_hold": "connectAi.key.closed",
  "machine.managed": "computerSetup.managedNotRemovable",
  "machine.managed_access": "computerSetup.managedAccess",
  "join.link_closed": "errors.join.linkClosed",
  "join.link_full": "errors.join.linkFull",
  "join.link_full_approval": "errors.join.linkFullApproval",
  "join.full": "errors.join.full",
  "join.rate_limited": "errors.join.rateLimited",
  "join.link_busy": "errors.join.linkBusy",
  "join.member": "errors.join.member",
  "portal.unavailable": "portal.unavailable",
  "portal.off": "portal.off.title",
  "join.denied": "errors.join.denied",
  "join.answered": "errors.join.answered",
  "join.expired": "errors.join.expired",
  "join.code_wrong": "errors.code.wrong",
  "join.code_expired": "errors.code.expired",
  "join.code_tries": "errors.code.tries",
  "join.code_limit": "errors.code.limit",
  "join.code_wait": "errors.code.wait",
  "join.code_needed": "errors.join.codeNeeded",
  "reauth.code": "errors.reauth.code",
  "reauth.code_wrong": "errors.code.wrong",
  "reauth.code_expired": "errors.code.expired",
  "reauth.code_tries": "errors.code.tries",
  "reauth.code_limit": "errors.code.limit",
  "reauth.code_wait": "errors.code.wait",
  // A new address for the account (apps/server auth.ts `changeAccountEmail`) and its "This wasn't me".
  "email.same": "shell.email.same",
  "email.held": "shell.email.held",
  "email.no_mail": "shell.email.noMail",
  "email.taken": "shell.email.taken",
  "email.undo_gone": "emailUndo.goneLead",
  "email.undo_taken": "emailUndo.takenLead",
  "invitation.ask_to_join": "errors.invitation.askToJoin",
  "org.create_invite_only": "errors.org.createInviteOnly",
  "org.not_restorable": "errors.org.notRestorable",
  "account.not_restorable": "errors.account.notRestorable",
  "issue.assignee_outside": "errors.issue.assigneeOutside",
  "issue_column.stage_full": "errors.issue.stageFull",
  "issue_project.name_taken": "errors.issue.projectNameTaken",
  "issue_project.archived": "errors.issue.projectArchived",
  "issue_project.too_many": "errors.issue.projectsFull",
  "issue.delete_forbidden": "errors.issue.deleteForbidden",
  "issue.audience_empty": "errors.issue.audienceEmpty",
  [REAUTH_PASSWORD]: "errors.reauth.password",
  [REAUTH_SIGN_IN]: "errors.reauth.signIn",
  EARLY_ACCESS_OTHER_EMAIL: "auth.earlyAccess.otherEmail",
  EARLY_ACCESS_EMAIL_UNVERIFIED: "auth.earlyAccess.unverified",
  // A provider's sign-up on a closed server comes back to /login with this code.
  SIGNUP_CLOSED: "auth.flow.closedRefused",
  // The first account of a server that waits for its owner's link: no sign-up makes it, Google's included (apps/server
  // auth.ts `OWNER_CLAIM_REQUIRED`, docs/adr/doug-0061-google-relay.md).
  OWNER_CLAIM_REQUIRED: "auth.flow.ownerWaitsLead",
  // A sign-up whose name is its password (apps/server auth.ts `NAME_IS_PASSWORD`).
  NAME_IS_PASSWORD: "auth.flow.nameIsPassword",
  // A sign-up with an address an account just left, held for its "This wasn't me" (apps/server auth.ts `EMAIL_HELD`).
  EMAIL_HELD: "auth.flow.emailHeld",
  // Better Auth's own refusals on sign-up or a password change (an expired reset link is the reset page's own state).
  USER_ALREADY_EXISTS: "auth.refused.linked",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: "auth.refused.linked",
  INVALID_EMAIL: "errors.said.validEmail",
  PASSWORD_TOO_SHORT: "auth.passwordHelp",
  PASSWORD_TOO_LONG: "auth.passwordTooLong",
  INVALID_PASSWORD: "errors.reauth.password",
  account_not_linked: "auth.unconfirmed",
  // A provider that hasn't confirmed its own address, to a confirmed account here (apps/server auth.ts `authHandler`).
  provider_email_unverified: "auth.providerUnverified",
  human_check: "errors.humanCheck",
  human_check_blocked: "errors.humanCheckBlocked",
  // TypeSafe refused the key pasted for Jev: said under its field, nothing kept.
  jev_key_invalid: "jev.steps.invalid",
  // GIPHY refused the key pasted for GIFs (ADR 0091): said under its field, nothing kept.
  gif_key_invalid: "settings.media.giphy.invalid",
  // A key's test call on save: nothing kept (`keyRefusal` adds the provider's words and where to fix it).
  provider_key_invalid: "settings.keyRefused",
  provider_key_no_credit: "settings.keyNoCredit",
  provider_key_denied: "settings.keyDenied",
  provider_key_management: "settings.keyManagement",
  "credential.in_use": "settings.keyInUse",
  "credential.default": "settings.removeDefaultBlocked",
  "github.repo_missing": "errors.github.repoMissing",
  "github.ref_missing": "errors.github.refMissing",
  // `count`: minutes until GitHub stops limiting the server.
  "github.limited": "errors.github.limited",
  "github.unreachable": "errors.github.unreachable",
  "wiki.github_no_notes": "errors.wiki.githubNoNotes",
  "wiki.github_too_large": "errors.wiki.githubTooLarge",
  "skill.no_skill_md": "errors.skill.noSkillMd",
  "skill.too_many_skills": "errors.skill.tooManySkills",
  "skill.invalid_name": "errors.skill.invalidName",
  "skill.invalid_description": "errors.skill.invalidDescription",
  "skill.too_large": "errors.skill.tooLarge",
  "skill.too_many_files": "errors.skill.tooManyFiles",
  "skill.repo_too_large": "errors.skill.repoTooLarge",
  "skill.link_too_large": "errors.skill.linkTooLarge",
  "skill.no_frontmatter": "errors.skill.noFrontmatter",
  "skill.body_too_long": "errors.skill.bodyTooLong",
  "skill.no_skill_md_zip": "errors.skill.noSkillMdZip",
  "skill.not_github_link": "errors.skill.notGithubLink",
  "skill.bad_zip": "errors.skill.badZip",
  "skill.connection_gone": "errors.skill.connectionGone",
  "skill.link_holds_several": "errors.skill.linkHoldsSeveral",
  "skill.link_renamed": "errors.skill.linkRenamed",
  "skill.no_link": "errors.skill.noLink",
  "skill.no_pending_update": "errors.skill.noPendingUpdate",
  "skill.file_too_large": "errors.skill.fileTooLarge",
  "skill.not_a_skill_file": "errors.skill.notASkillFile",
  "skill.name_taken": "errors.skill.nameTaken",
  "skill.run_no_steps": "errors.skill.runNoSteps",
  "skill.duplicate_input": "errors.skill.duplicateInput",
  "skill.step_required": "errors.skill.stepRequired",
  // Skills from the person's computer (docs/adr/doug-0153-skills-from-the-computer.md).
  "skill.computer_too_large": "errors.skill.computerTooLarge",
  "skill.computer_gone": "errors.skill.computerGone",
  "machine.skills_system": "errors.skill.computerSystem",
  "machine.skills_outdated": "errors.said.updateComputerApp",
  "skill.pick_missing": "skills.pickMissing",
  // The owner's phone line (docs/adr/doug-0035-phone-calls.md): an address or a token the calling service refused.
  "phone.url_invalid": "errors.said.checkAddress",
  "phone.token_invalid": "errors.phone.tokenInvalid",
  "phone.unreachable": "errors.phone.unreachable",
  "phone.no_credits": "errors.phone.noCredits",
  "phone.about_long": "errors.phone.aboutLong",
  "phone.about_needed": "errors.phone.aboutNeeded",
  "phone.no_doug": "errors.phone.noDoug",
  "phone.no_line": "errors.phone.noLine",
  "phone.not_allowed": "errors.phone.notAllowed",
  "phone.number_invalid": "errors.phone.numberInvalid",
  "phone.number_needed": "errors.phone.numberNeeded",
  "phone.verify_unsupported": "errors.phone.verifyUnsupported",
  "phone.verify_failed": "errors.phone.verifyFailed",
  "phone.takeover_unsupported": "errors.phone.takeoverUnsupported",
  "phone.call_ended": "errors.phone.callEnded",
  "phone.failed": "errors.phone.failed",
  // Doug Wallet (docs/adr/doug-0135-doug-wallet.md) and the credit service it pays from, each with what to do next.
  "wallet.off": "errors.wallet.off",
  "wallet.unavailable": "errors.wallet.unavailable",
  "media.no_credits": "errors.wallet.noCredits",
  "media.refused": "errors.wallet.refused",
  "media.unavailable": "errors.wallet.serviceUnavailable",
  "media.local_unavailable": "mediaGen.unreached.title",
  // A reference for media generation (ADR doug-0011): too large, or not a picture, a video or an audio file.
  "media.ref_too_large": "errors.media.refTooLarge",
  "media.ref_type": "errors.media.refType",
  // An agent's face animated by state (docs/adr/doug-0167-animated-agent-pictures.md).
  "agent_picture.no_photo": "errors.agentPicture.noPhoto",
  "agent_picture.too_heavy": "errors.agentPicture.tooHeavy",
  "agent_picture.too_large": "errors.agentPicture.tooLarge",
  "agent_picture.type": "errors.agentPicture.type",
  "agent_picture.unreadable": "errors.agentPicture.unreadable",
  "agent_picture.no_gif": "errors.agentPicture.noGif",
  "agent_picture.no_model": "errors.agentPicture.noModel",
  // A switch for something the wallet doesn't pay for (docs/adr/doug-0135-doug-wallet.md §9).
  "wallet.unknown_service": "errors.wallet.unknownService",
  // The Meetings hub (docs/adr/doug-0127-meetings-hub.md): scheduling, calendars and the joining rule.
  "meeting_hub.attendee_invalid": "errors.meetingHub.attendeeInvalid",
  "meeting_hub.too_many_attendees": "errors.meetingHub.tooManyAttendees",
  "meeting_hub.calendar_failed": "errors.meetingHub.calendarFailed",
  "meeting_hub.calendar_read_only": "errors.meetingHub.calendarReadOnly",
  "meeting_hub.calendar_not_connected": "errors.meetingHub.calendarNotConnected",
  "meeting_hub.no_link": "errors.meetingHub.noLink",
  "meeting_hub.rules_invalid": "errors.meetingHub.rulesInvalid",
  "meeting_hub.time_invalid": "errors.meetingHub.timeInvalid",
  "meeting_hub.title_required": "errors.meetingHub.titleRequired",
  // Deciding on a review whose conversation was archived meanwhile (docs/adr/doug-0007-video-review.md).
  "video_review.no_conversation": "errors.review.noConversation",
  // Refusals a person can meet in the CRM, CSV imports, boards, calls, measurements, mail and reviews: said in plain words.
  "account.system": "errors.account.system",
  board_access_denied: "errors.kanban.noAccess",
  "browser.hidden": "errors.browser.hidden",
  "bug_report.invite_invalid": "errors.bugReport.inviteInvalid",
  "bug_report.invite_only": "errors.bugReport.inviteOnly",
  "bug_report.invite_used": "errors.bugReport.inviteUsed",
  "connector.bundle_disabled": "errors.connector.bundleDisabled",
  "connector.bundle_empty": "errors.connector.bundleEmpty",
  "connector.bundle_unknown": "errors.connector.bundleUnknown",
  "marketplace.contains_secret": "errors.said.looksSecret",
  "marketplace.personal_skill": "errors.marketplace.personalSkill",
  "marketplace.protected_house": "errors.marketplace.protectedHouse",
  "marketplace.reserved_author": "errors.marketplace.reservedAuthor",
  "crm.company": "errors.crm.company",
  "crm.duplicate": "errors.crm.duplicate",
  "crm.email": "errors.crm.email",
  "crm.limit": "errors.crm.limit",
  "crm.merge_same": "errors.crm.mergeSame",
  "crm.name": "errors.crm.name",
  "crm.not_found": "errors.crm.notFound",
  "crm.owner": "errors.crm.owner",
  "crm.phone": "errors.crm.phone",
  "whatsapp.not_found": "errors.crm.whatsappNotFound",
  "whatsapp.ai_failed": "errors.whatsapp.aiFailed",
  "whatsapp.meta_unsupported": "errors.whatsapp.metaUnsupported",
  "whatsapp.no_pix": "errors.whatsapp.noPix",
  "whatsapp.shortcut_taken": "errors.whatsapp.shortcutTaken",
  "whatsapp.voice_unavailable": "errors.whatsapp.voiceUnavailable",
  "whatsapp.suggestion_stale": "errors.whatsapp.suggestionStale",
  // An agent's own mailbox (docs/adr/doug-0134-agent-mailbox.md): making it and reading it.
  "agent_mail.off": "errors.agentMail.off",
  "agent_mail.exists": "errors.agentMail.exists",
  "agent_mail.invalid_address": "errors.agentMail.invalidAddress",
  "agent_mail.address_taken": "errors.agentMail.addressTaken",
  "agent_mail.none": "errors.agentMail.none",
  "agent_mail.message_not_found": "errors.agentMail.messageNotFound",
  "agent_mail.attachment_not_found": "errors.agentMail.attachmentNotFound",
  "agent_mail.address_limit": "errors.agentMail.addressLimit",
  "agent_mail.relay_blocked": "errors.agentMail.relayBlocked",
  "csv.empty": "errors.csv.empty",
  "csv.headers": "errors.csv.headers",
  "csv.limit": "errors.csv.limit",
  "csv.malformed": "errors.csv.malformed",
  "csv.too_large": "errors.csv.tooLarge",
  "kanban.company": "errors.kanban.company",
  "kanban.contact": "errors.kanban.contact",
  "kanban.field_filters": "errors.kanban.fieldFilters",
  "kanban.field_type": "errors.kanban.fieldType",
  "kanban.field_unknown": "errors.kanban.fieldUnknown",
  "kanban.field_value": "errors.kanban.fieldValue",
  "kanban.kind": "errors.kanban.kind",
  "kanban.link": "errors.kanban.link",
  "kanban.stage_kind": "errors.kanban.stageKind",
  "kanban.url": "errors.kanban.url",
  "live_room.no_agents": "errors.liveRoom.noAgents",
  "live_room.not_agent": "errors.liveRoom.notAgent",
  "live_voice.no_agent": "errors.liveRoom.agentNotHere",
  "phone.no_agent": "errors.phone.noAgent",
  "session.no_agent": "errors.session.noAgent",
  "machine.calibrate_mac_only": "errors.calibration.macOnly",
  "machine.calibrate_outdated": "errors.calibration.outdated",
  "machine.calibration_level": "errors.calibration.level",
  "machine.calibration_missing": "errors.calibration.missing",
  "machine.calibration_not_found": "errors.calibration.notFound",
  "machine.calibration_nothing_applied": "errors.calibration.nothingApplied",
  "mail.address_mismatch": "errors.mail.addressMismatch",
  "mail.google_disabled": "errors.mail.googleDisabled",
  "mail.google_scope_missing": "errors.mail.googleScopeMissing",
  "routine.agent_archived": "errors.routine.agentArchived",
  "validation.too_long": "errors.tooLongMax",
  "video_review.bad_width": "errors.review.badWidth",
  "video_review.file_removed": "errors.review.fileRemoved",
  "video_review.bad_timeline": "errors.review.badTimeline",
  // A client's decision on the approval portal that came too late, or on a version they didn't see (doug-0031).
  "portal.already_answered": "errors.said.alreadyDone",
  "portal.version_changed": "errors.said.changed",
  // A signature agents ask for (docs/adr/doug-0171-draw-to-sign.md): answered, ended, or a file it can't go on.
  "signature.closed": "errors.said.alreadyDone",
  "signature.bad_drawing": "errors.signature.badDrawing",
  "signature.file_gone": "errors.signature.fileGone",
  "signature.file_unreadable": "errors.signature.fileUnreadable",
  "handle.invalid": "errors.handle.invalid",
  "handle.taken": "errors.handle.taken",
  "handle.taken_by_agent": "errors.handle.takenByAgent",
  slug_taken: "errors.wiki.titleTaken",
  "wiki.title_characters": "errors.wiki.titleCharacters",
  "wiki.title_empty_slug": "errors.wiki.titleNoLetters",
  // With its sizes, `limitRefusalText` says it first: this line is for a refusal that names none.
  "message.too_long": "channel.tooLong.fix",
  // GIFs and stickers (ADR 0091): off in the workspace (or no GIF search on this server), a GIF gone, or the GIF
  // search not answering.
  "message.reply_not_found": "errors.replyGone",
  // A file kept from an unsent draft (a day at most) that was deleted from the Drive meanwhile.
  "message.attachment_not_found": "errors.attachmentGone",
  "search.timeout": "errors.searchTimeout",
  "message.media_off": "errors.media.off",
  "message.media_not_found": "errors.media.notFound",
  "gifs.off": "errors.media.gifsOff",
  "gifs.unavailable": "errors.media.gifsUnavailable",
  // Boards and widgets (ADR 0135).
  "dashboard.not_found": "dashboards.errors.notFound",
  "dashboard.forbidden": "dashboards.errors.forbidden",
  "dashboard.home_fixed": "dashboards.errors.homeFixed",
  "dashboard.roles_required": "dashboards.errors.rolesRequired",
  "dashboard.role_unknown": "dashboards.errors.roleUnknown",
  "dashboard.title_required": "dashboards.errors.titleRequired",
  "dashboard.too_many": "dashboards.errors.tooMany",
  "dashboard.publish_forbidden": "dashboards.errors.publishForbidden",
  "dashboard.proposal_none": "dashboards.errors.proposalNone",
  "dashboard.proposal_not_yours": "dashboards.errors.proposalNotYours",
  "widget.not_found": "dashboards.errors.widgetNotFound",
  "widget.too_many": "dashboards.errors.widgetTooMany",
  "widget.scheduled_cap": "dashboards.errors.scheduledCap",
  "widget.agent_unreachable": "dashboards.errors.agentUnreachable",
  "widget.agent_archived": "dashboards.errors.agentArchived",
  "widget.block_not_found": "dashboards.errors.blockNotFound",
  "widget.block_changed": "dashboards.errors.blockChanged",
  "widget.block_audience": "dashboards.errors.blockAudience",
  "widget.block_part": "dashboards.errors.blockPart",
  "widget.not_agent_message": "dashboards.errors.notAgentMessage",
  "widget.prompt_required": "dashboards.errors.promptRequired",
  "widget.not_tested": "dashboards.errors.notTested",
  "widget.needs_ai": "dashboards.errors.needsAi",
  // Worded with its wait by `knownErrorText` (`widgetWaitText`); this line only names its family.
  "widget.waiting": "widgets.wait.planUnknown",
  // The Vault (ADR 0144): what a person typed, who may see or use an item, an import, a card's "Save to the Vault".
  "vault.invalid": "errors.vault.invalid",
  "vault.not_found": "errors.vault.notFound",
  "vault.title_required": "errors.vault.titleRequired",
  // `max`: the limit the field passed (characters, or bytes for a value).
  "vault.too_long": "errors.vault.tooLong",
  "vault.not_https": "errors.vault.notHttps",
  "vault.key_name_invalid": "errors.vault.keyNameInvalid",
  "vault.key_name_reserved": "errors.vault.keyNameReserved",
  "vault.key_name_taken": "errors.vault.keyNameTaken",
  "vault.contact_empty": "errors.vault.contactEmpty",
  "vault.team_needs_permission": "errors.vault.teamNeedsPermission",
  "vault.external_read_only": "errors.vault.externalReadOnly",
  "vault.changed_meanwhile": "errors.vault.changedMeanwhile",
  "vault.no_value": "errors.vault.noValue",
  "vault.missing": "errors.vault.missing",
  "vault.not_allowed": "errors.vault.notAllowed",
  "vault.too_many_items": "errors.vault.tooManyItems",
  "vault.audience_invalid": "errors.vault.audienceInvalid",
  "vault.agents_invalid": "errors.vault.agentsInvalid",
  "vault.too_many_agents": "errors.vault.tooManyAgents",
  "vault.too_many_roles": "errors.vault.tooManyRoles",
  "vault.too_many_people": "errors.vault.tooManyPeople",
  "vault.unknown_agent": "errors.vault.agentsInvalid",
  "vault.unknown_role": "errors.vault.audienceInvalid",
  "vault.csv_too_large": "errors.vault.csvTooLarge",
  "vault.csv_too_many_rows": "errors.vault.csvTooManyRows",
  "vault.csv_unrecognized": "errors.vault.csvUnrecognized",
  "vault.unreadable": "errors.vault.unreadable",
  "vault.too_many_keys": "vault.env.tooMany",
  "vault.request_not_delivered": "errors.vault.requestNotDelivered",
  "vault.request_not_savable": "errors.vault.requestNotSavable",
  "vault.source_unknown": "errors.vault.sourceUnknown",
  "vault.source_error": "errors.vault.sourceError",
  // A password manager's refusal (`VaultSourceError`), as `vault.source.<code>`.
  "vault.source.auth_failed": "errors.vault.source.authFailed",
  "vault.source.locked": "errors.vault.source.locked",
  "vault.source.many_vaults": "errors.vault.source.manyVaults",
  "vault.source.no_vault": "errors.vault.source.noVault",
  "vault.source.folder_missing": "errors.vault.source.folderMissing",
  "vault.source.not_found": "errors.vault.source.notFound",
  "vault.source.rate_limited": "errors.vault.source.rateLimited",
  "vault.source.unreachable": "errors.vault.source.unreachable",
  "vault.source.unsupported": "errors.vault.source.unsupported",
  "vault.source.invalid_input": "errors.vault.source.invalidInput",
  "account.login_not_found": "errors.said.gone",
  "device.not_found": "errors.said.gone",
  "account.not_found": "errors.said.gone",
  "account.invalid": "errors.said.gone",
  "action.not_found": "errors.said.gone",
  "action.target_gone": "errors.said.gone",
  "action_card.not_found": "errors.said.gone",
  "agent_proposal.not_found": "errors.said.gone",
  "approval_cover.not_found": "errors.said.gone",
  "database.not_found": "errors.said.gone",
  "follow_up.not_found": "errors.said.gone",
  "message.not_found": "errors.said.gone",
  "mission.command_not_found": "errors.said.gone",
  "mission.delivery_item_not_found": "errors.said.gone",
  "mission.delivery_not_found": "errors.said.gone",
  "mission.join_not_found": "errors.said.gone",
  "mission.rule_not_found": "errors.said.gone",
  "pull.not_found": "errors.said.gone",
  "right_hand.not_found": "errors.said.gone",
  "routine.no_webhook": "errors.said.gone",
  "task.not_found": "errors.said.gone",
  "team_proposal.no_agent": "errors.said.gone",
  "team_proposal.not_found": "errors.said.gone",
  "upload.not_found": "errors.said.gone",
  "wiki.page_not_found": "errors.said.gone",
  "wiki.version_not_found": "errors.said.gone",
  "action.already_undone": "errors.said.alreadyDone",
  "device.request_not_found": "errors.said.alreadyDone",
  "action.not_undone": "errors.said.alreadyDone",
  "action_card.asked": "errors.said.alreadyDone",
  "action_card.decided": "errors.said.alreadyDone",
  // A card that names all it does (an invite's addresses, a key) is applied only by an app that words it.
  "action_card.update_app": "errors.rightHand.updateApp",
  "action_card.nobody_new": "errors.rightHand.nobodyNew",
  "agent_proposal.asked": "errors.said.alreadyDone",
  "approval.not_ahead": "errors.said.alreadyDone",
  "approval.not_cancelable": "errors.said.alreadyDone",
  "browser.handoff_over": "errors.said.alreadyDone",
  "choices.answered": "errors.said.alreadyDone",
  "follow_up.not_pending": "errors.said.alreadyDone",
  "join.verified": "errors.said.alreadyDone",
  "message.already_sent": "errors.said.alreadyDone",
  "mission.already_participant": "errors.said.alreadyDone",
  "mission.delivery_decided": "errors.said.alreadyDone",
  "mission.join_decided": "errors.said.alreadyDone",
  "mission.review_decided": "errors.said.alreadyDone",
  "poll.closed": "errors.said.alreadyDone",
  "proposal.asked": "errors.said.alreadyDone",
  "proposal.decided": "errors.said.alreadyDone",
  "right_hand.undone": "errors.said.alreadyDone",
  run_finished: "errors.said.alreadyDone",
  "secret.closed": "errors.said.alreadyDone",
  "team_week.done": "errors.said.alreadyDone",
  "upload.not_pending": "errors.said.alreadyDone",
  // What an invite card names (a role) moved since: the server rewrote the card, so a refresh shows it as it is.
  "action_card.changed": "errors.said.changed",
  "agent.mail_loss_changed": "errors.said.changed",
  "mission.plan_conflict": "errors.said.changed",
  "run.state_changed": "errors.said.changed",
  "action.changed_since": "errors.said.tooLateUndo",
  "action.expired": "errors.said.tooLateUndo",
  "action.not_undoable": "errors.said.tooLateUndo",
  "right_hand.changed_since": "errors.said.tooLateUndo",
  "right_hand.undo_expired": "errors.said.tooLateUndo",
  "approval_cover.ends_past": "errors.said.futureTime",
  "notifications.snooze_in_past": "errors.said.futureTime",
  "schedule.in_the_past": "errors.said.futureTime",
  "when.past": "errors.said.futureTime",
  "notifications.snooze_too_far": "errors.said.tooFar",
  "when.too_far": "errors.said.tooFar",
  "calendar.invalid_date": "errors.said.checkDate",
  "calendar.not_invited": "errors.said.notInvited",
  "notifications.bad_snooze": "errors.said.checkDate",
  "schedule.invalid_datetime": "errors.said.checkDate",
  "schedule.invalid_time": "errors.said.checkDate",
  "schedule.invalid_start": "errors.said.checkDate",
  "schedule.invalid_until": "errors.said.checkDate",
  "schedule.until_before_start": "errors.said.checkDate",
  "agent_group.not_member": "errors.said.notInWorkspace",
  "approval_cover.not_member": "errors.said.notInWorkspace",
  "account.invalid_email": "errors.said.validEmail",
  invalid_email: "errors.said.validEmail",
  "join.invalid_email": "errors.said.validEmail",
  "mail.invalid_address": "errors.said.validEmail",
  "mail.invalid_alias": "errors.said.validEmail",
  "mail.invalid_from": "errors.said.validEmail",
  "mail.invalid_rule": "errors.said.validEmail",
  "database.too_many": "errors.said.tooMany",
  // Integration apps (ADR 0251): Settings › Integrations.
  "integration.too_many": "errors.said.tooMany",
  "integration.too_many_channels": "errors.said.tooMany",
  "integration.name_required": "errors.said.fillIn",
  "integration.not_found": "errors.said.gone",
  "integration.channel": "errors.said.gone",
  "endpoint.too_many_models": "errors.said.tooMany",
  "mail.too_many_addresses": "errors.said.tooMany",
  "mail.too_many_aliases": "errors.said.tooMany",
  "mail.too_many_folders": "errors.said.tooMany",
  "message.too_many_attachments": "errors.said.tooMany",
  "pins.limit": "errors.said.tooMany",
  "routine.too_many_actions": "errors.said.tooMany",
  token_limit: "errors.said.tooMany",
  "voice.limit": "errors.said.tooMany",
  "wiki.folder_depth": "errors.said.tooMany",
  "wiki.import_too_many": "errors.said.tooMany",
  "database.host_required": "errors.said.fillIn",
  "device.name_required": "errors.said.fillIn",
  "database.password_required": "errors.said.fillIn",
  "database.user_required": "errors.said.fillIn",
  "endpoint.no_models": "errors.said.fillIn",
  "mail.hosts_required": "errors.said.fillIn",
  "mail.password_required": "errors.said.fillIn",
  "mission.delivery_note_required": "errors.said.fillIn",
  "reminder.text_required": "errors.said.fillIn",
  "routine.connector_inbox_invalid": "errors.said.fillIn",
  "routine.connector_not_found": "errors.said.fillIn",
  "routine.mail_account_not_found": "errors.said.fillIn",
  "routine.name_required": "errors.said.fillIn",
  "routine.once_needs_time": "errors.said.fillIn",
  "routine.prompt_required": "errors.said.fillIn",
  "routine.schedule_required": "errors.said.fillIn",
  "storage.credentials_required": "errors.said.fillIn",
  "wiki.folder_required": "errors.said.fillIn",
  "wiki.title_required": "errors.said.fillIn",
  "browser.bad_address": "errors.said.checkAddress",
  "database.port": "errors.said.checkAddress",
  "database.url": "errors.said.checkAddress",
  "url.credentials": "errors.said.checkAddress",
  "url.https_required": "errors.said.checkAddress",
  "url.internal": "errors.said.checkAddress",
  "url.invalid": "errors.said.checkAddress",
  "url.not_found": "errors.said.checkAddress",
  "database.too_long": "errors.said.tooLong",
  "right_hand_approvals.guidance": "errors.said.tooLong",
  "status.too_long": "errors.said.tooLong",
  "wiki.body_too_long": "errors.said.tooLong",
  "account.runner_old": "errors.said.updateComputerApp",
  "machine.access_outdated": "errors.said.updateComputerApp",
  "machine.cli_outdated": "errors.said.updateComputerApp",
  "machine.cli_mcp_outdated": "errors.said.updateComputerApp",
  "machine.outdated": "errors.said.updateComputerApp",
  "machine.updates_itself": "errors.said.computerUpdatesItself",
  "database.disabled": "errors.said.offHere",
  "mail.composio_disabled": "errors.said.offHere",
  "mail.imap_disabled": "errors.said.offHere",
  "secret.computer_changed": "errors.said.offHere",
  "voice.unavailable": "errors.said.offHere",
  "voice.no_engine": "errors.said.offHere",
  "reminder.agent_not_here": "errors.said.notInConversation",
  "reminder.person_not_here": "errors.said.notInConversation",
  "account.begin_failed": "errors.said.accountStart",
  "account.in_use": "errors.said.accountInUse",
  "ai.still_missing": "errors.said.noAiYet",
  "artifact.purged": "errors.said.filePurged",
  "block.secret": "errors.said.looksSecret",
  "block.spec": "errors.said.blockSpec",
  "browser.not_in_control": "errors.said.takeControl",
  "browser_profile.busy": "errors.said.profileBusy",
  "browser_profile.name_taken": "errors.said.nameTaken",
  "browser_profile.tool_off": "browser.profiles.toolOff",
  "browser_profile.unavailable": "browser.profiles.notOpened",
  "channel.delete_name": "errors.said.deleteName",
  "channel.general": "errors.said.generalKept",
  "channel.general_stays": "errors.said.generalStays",
  "connector.mcp_status": "errors.said.mcpUnreachable",
  "connector.mcp_unreachable": "errors.said.mcpUnreachable",
  "connector.not_approved": "errors.said.notApproved",
  "join.invited": "errors.said.alreadyInvited",
  "join.waiting": "errors.said.alreadyAsked",
  "mail.already_connected": "errors.said.mailboxConnected",
  "mail.send_without_asking_needs_recipients": "errors.said.sendNeedsRecipients",
  "mission.executor_unavailable": "errors.mission.executorUnavailable",
  "mission.tasks_live": "errors.said.missionLive",
  "org.create_refused": "errors.said.createRefused",
  "reminder.no_agent": "errors.said.noAgentToRemind",
  "routine.connector_agent_cannot_read": "errors.said.agentCantRead",
  "routine.connector_not_yours": "errors.said.connectionNotYours",
  "routine.mail_agent_cannot_read": "errors.said.agentCantRead",
  "schedule.never": "errors.said.neverHappens",
  sole_owner: "errors.said.soleOwner",
  "storage.test_first": "errors.said.testFirst",
  "storage.provided_off": "errors.said.providedOff",
  "storage.provided_failed": "errors.said.storageServer",
  "voice.bad_duration": "errors.said.voiceLength",
  "voice.too_large": "errors.said.voiceLength",
  "upload.expired": "errors.said.sendAgain",
  // The feedback form (ADR 0160): a file that went before the feedback was sent, or too many waiting to be sent.
  "feedback.files_gone": "errors.feedback.filesGone",
  "feedback.files_pending": "errors.feedback.filesPending",
  "upload.sha_mismatch": "errors.said.sendAgain",
  gif_key_env: "errors.said.serverKey",
  jev_key_env: "errors.said.serverKey",
  "oauth.link_expired": "oauthReturn.expired",
  "oauth.link_used": "oauthReturn.used",
  "oauth.other_account": "oauthReturn.otherAccount",
  "github_app.not_visible": "githubApp.notVisible",
  "github_app.other_workspace": "githubApp.otherWorkspace",
  "github_app.installed_outside": "githubApp.installedOutside",
  "github_app.owner_required": "githubApp.requested",
  "github_app.owner_unknown": "githubApp.ownerUnknown",
  "github_app.misconfigured": "githubApp.misconfigured",
  github_app_env: "githubApp.server.line.env",
} as const;

/** Better Auth's code when a blocked account tries to sign in (the server's `session.create.before` hook). */
export const ACCOUNT_BLOCKED = "ACCOUNT_BLOCKED";

/** Better Auth's code when an early-access link signs up another address than the one it was sent to. */
/**
 * Better Auth's refusal of a provider sign-in to an address whose password account isn't confirmed yet: it links none,
 * since whoever made that account may not own the address (mirrors apps/server auth.ts).
 */
export { ACCOUNT_NOT_LINKED, EARLY_ACCESS_OTHER_EMAIL };

/** Where a restriction on TALOS Cloud is contested. */
export const LEGAL_EMAIL = "legal@talos.app";

/** The reason agentes.chat Cloud's automatic hold is set with: it reads as the review line, never "on hold: review". */
const REVIEW_REASON = "review";

/**
 * Mirror of what agentes.chat Cloud's automatic hold names, as `review.<category>`: the review line says it. Any other
 * category reads as plain `review`.
 */
const REVIEW_FLAGGED = ["phishing_impersonation", "account_takeover", "fraud", "illegal_content"] as const;

/** The category a `review.<category>` reason names when the apps know it (`standing.cloud.reviewWhat`), else undefined. */
export const reviewFlaggedOf = (reason: string) =>
  REVIEW_FLAGGED.find((category) => reason === `${REVIEW_REASON}.${category}`);

/**
 * Reasons agentes.chat Cloud sets that rest on no Terms section, so nothing to contest: the automatic hold has a line
 * of its own, and `ended` holds a workspace whose plan ended, a billing matter.
 */
const UNCONTESTED: ReadonlySet<string> = new Set([REVIEW_REASON, "ended"]);

/**
 * What the server says of a restriction besides its code: the reason the workspace is told, and on TALOS
 * Cloud `cloud` (`"true"` in a run's values, which are text) with a held agent's or a blocked account's kind.
 */
export interface RestrictionFacts {
  reason?: unknown;
  kind?: unknown;
  cloud?: unknown;
}

/**
 * A restriction in the person's words, the one place the apps pick it: a workspace on hold, suspended or being
 * deleted and a held agent (the API's `org.paused`, `org.suspended`, `org.deleting` and `agent.paused`, or a run's
 * `run.org_paused`…), a refused workspace (`org.create_refused`) and a blocked account (`ACCOUNT_BLOCKED`). On
 * agentes.chat Cloud the line of its kind, with the Terms section and how to contest it. Elsewhere the words it always
 * had. Null for any other code.
 */
export function restrictionLine(
  t: TFunction,
  code: string | null | undefined,
  facts?: RestrictionFacts | null,
): string | null {
  const cloud = facts?.cloud === true || facts?.cloud === "true";
  const reason = typeof facts?.reason === "string" ? facts.reason.trim() : "";
  const kind = facts?.kind;
  const email = { email: LEGAL_EMAIL };
  const contested = (line: string) =>
    cloud && !UNCONTESTED.has(reason) ? `${endSentence(line)} ${t("standing.cloud.contest", email)}` : line;
  switch (code?.startsWith("run.") ? code.slice(4).replace("_", ".") : code) {
    case "org.paused": {
      // A billing hold (ADR 0079) is said in words of its own, never as the reason.
      const billing = billingHoldOf({ state: "hold", reason });
      if (billing) return t(`standing.billing.${billing}`);
      const flagged = reviewFlaggedOf(reason);
      if (cloud && flagged)
        return t("standing.cloud.reviewFor", { ...email, what: t(`standing.cloud.reviewWhat.${flagged}`) });
      if (cloud && (reason === REVIEW_REASON || reason.startsWith(`${REVIEW_REASON}.`)))
        return t("standing.cloud.review", email);
      return reason ? contested(t("standing.onHold", { reason })) : t("standing.paused");
    }
    case "org.suspended":
      return reason ? contested(t("standing.suspendedFor", { reason })) : t("standing.suspended");
    case "org.deleting":
      return t("errors.org.deleting");
    case "agent.paused":
      if (cloud && kind === "network") return t("standing.cloud.agentNetwork", email);
      if (cloud && kind === "operator") return t("standing.cloud.agentOperator", email);
      return t("standing.agentPaused");
    case "org.create_refused":
      return cloud ? t("standing.cloud.createRefused", email) : t("standing.createRefused");
    case ACCOUNT_BLOCKED:
      if (cloud && kind === "abuse") return t("standing.cloud.blockedAbuse", email);
      if (cloud && kind === "legal") return t("standing.cloud.blockedLegal", email);
      return contested(t("auth.accountBlocked"));
    default:
      return null;
  }
}

/** The hold banner's line: the reason when the workspace is told one, else what a refused run says. Null unless on hold. */
export function holdText(t: TFunction, standing: OrgStanding | null | undefined): string | null {
  if (standing?.state !== "hold") return null;
  return restrictionLine(t, "org.paused", standing);
}

/** The suspended screen's line: why, when the workspace is told, else that it is closed for now. */
export function suspendedText(t: TFunction, standing: Pick<OrgStanding, "reason" | "cloud"> | null | undefined) {
  const told = standing?.reason ? restrictionLine(t, "org.suspended", standing) : null;
  return told ?? t("standing.screen.text");
}

/**
 * Where a workspace on hold or suspended asks for help: the server's address (`SUPPORT_EMAIL`), else "ask the
 * people who run this server" (`support.ask`). On the Cloud nobody else runs it, so without an address, nothing.
 * Nothing either until `auth-config` answers.
 */
export function supportLineOf(
  config: Pick<AuthConfig, "supportEmail" | "workspaceComputer"> | undefined,
): { email: string } | "ask" | null {
  if (!config) return null;
  if (config.supportEmail) return { email: config.supportEmail };
  return config.workspaceComputer ? null : "ask";
}

/** "Continuar" refused: these say why (anything else is a plain "couldn't continue"). */
export const CONTINUE_ERRORS: ReadonlySet<string> = new Set([
  "run.not_continuable",
  "run.agent_busy",
  "run.continue_forbidden",
]);

export const errorCode = (error: unknown) => (error instanceof ApiError ? error.code : undefined);

/**
 * Where Sua conta › E-mail says why a new address was refused, web and phone: under the address (`email.same`,
 * `email.held`, `email.taken`), under the code (`reauth.code_*`), else on its own. A code that went out a moment ago
 * (`reauth.code_wait`) is no refusal: the code's countdown says it.
 */
export function emailChangeRefusal(error: unknown): "address" | "code" | "wait" | "other" | null {
  const code = errorCode(error);
  if (!error) return null;
  if (code === "reauth.code_wait") return "wait";
  if (code === "email.same" || code === "email.held" || code === "email.taken") return "address";
  return code?.startsWith("reauth.code") ? "code" : "other";
}

export { answerWithin, isGone, noAnswer, type SendFailure, sendFailureOf, sendWaits, serverUnreachable, sessionEnded };

/** A failed message's line: "Não enviada." and the refusal kept on it in the person's words, else that something went wrong. */
export const sendFailureText = (t: TFunction, failure: SendFailure | undefined, locale?: string): string =>
  t("channel.notSentWhy", {
    why: failure
      ? errorText(t, new ApiError(failure.status, failure.code, failure.message, failure.params), locale)
      : t("channel.notSentUnknown"),
  });

/** Sending the same text again can't work: it has to change first. */
export const sendNeedsEdit = (failure: SendFailure | undefined) => failure?.code === "message.too_long";

/**
 * A known server code in the person's language, and any other limit (a 429, or `rate_limited`) as "too many tries",
 * since the server says those in English. Null for anything else (the caller keeps its own words). `locale`
 * writes the sizes a limit's refusal names.
 */
export function knownErrorText(t: TFunction, error: unknown, locale = "en"): string | null {
  if (!(error instanceof ApiError)) return null;
  const restriction = restrictionLine(t, error.code, error.params);
  if (restriction) return restriction;
  const limit = limitRefusalText(t, locale, error.code, error.params);
  if (limit) return limit;
  // An agent that doesn't answer this person (`audienceError`): whom it answers, by name.
  if (
    (error.code === "audience.only" || error.code === "audience.nobody") &&
    typeof error.params?.agentName === "string"
  ) {
    const g = agentGrammar(error.params.agentName);
    const names = Array.isArray(error.params.names)
      ? error.params.names.filter((n): n is string => typeof n === "string")
      : [];
    return names.length > 0
      ? t("audience.notice.only", { ...g, names: joinNames(names, t) })
      : t("audience.notice.nobody", g);
  }
  // The person who connected the mailbox is gone or unnamed: no blank name in the sentence.
  if (error.code === "mail.owner_only" && !error.params?.ownerName)
    return t("errors.mail.ownerOnlyUnknown", error.params);
  if (error.code === "browser_profile.unavailable")
    return t("browser.profiles.notOpened", { machine: error.params?.machineName ?? "" });
  // `provider`: the provider whose key is missing, when the server could name it.
  if (error.code === "missing_credential" && typeof error.params?.provider === "string")
    return t("agentPage.activity.errors.missing_credential", error.params);
  // A widget's run waits (Update now, Resolve): what for, and when it picks up, on the reader's clock.
  if (error.code === "widget.waiting") {
    const wait = widgetWaitOf(error.params);
    const name = typeof error.params?.agentName === "string" ? error.params.agentName : "";
    return wait ? widgetWaitText(t, locale, wait, name) : t("widgets.wait.planUnknown", { name });
  }
  // Own keys only: a code from an address (`/login?error=toString`) names no line of Object's.
  const key = Object.hasOwn(KNOWN, error.code) ? KNOWN[error.code as keyof typeof KNOWN] : undefined;
  // The limit the server said (`maxMb`: an import's file keeps 50 MB), else a conversation's file's.
  if (key)
    return t(key, {
      max: typeof error.params?.maxMb === "number" ? error.params.maxMb : MAX_UPLOAD_MB,
      ...error.params,
    });
  // The server's validator refused a field: its English is for developers, never shown in any language.
  const issue = error.code === "invalid_request" ? error.params?.issue : undefined;
  if (typeof issue === "string")
    return t(
      Object.hasOwn(FIELD_ISSUES, issue) ? FIELD_ISSUES[issue as keyof typeof FIELD_ISSUES] : "errors.said.input",
    );
  return error.status === 429 || error.code === "rate_limited" ? t("common.tooMany") : null;
}

/** The kind of field a validation failure names (`params.issue`, apps/server http/errors.ts), by its words. */
const FIELD_ISSUES = {
  too_long: "errors.said.tooLong",
  too_many: "errors.said.tooMany",
  missing: "errors.said.fillIn",
} as const;

/** The app has its own line for this server code. */
export const hasWordsFor = (code: string) => Object.hasOwn(KNOWN, code);

/**
 * `knownErrorText` for the person an invitation is for: a full workspace says whom to tell, never its numbers,
 * which are for its admins.
 */
export const invitedErrorText = (t: TFunction, error: unknown, locale?: string): string | null =>
  errorCode(error) === "org.members_full" ? t("errors.org.membersFull") : knownErrorText(t, error, locale);

/**
 * The device says it has no network: a browser's `navigator.onLine`. React Native has none, so the phone says the
 * server is out of reach instead.
 */
const deviceOffline = () => (globalThis as { navigator?: { onLine?: boolean } }).navigator?.onLine === false;

/** No answer at all, in the person's words: offline, or the server out of reach. */
const noAnswerText = (t: TFunction) => t(deviceOffline() ? "common.offline" : "common.unreachable");

/**
 * The words of a refusal the app has no line for: in English, the server's own (written for people) for a 4xx and for
 * a computer's own refusal (its 503 `machine.<code>`); in any other language a plain line by what kind of refusal it
 * is, never English mid-screen. Something gone reads the plain line in every language: the server's "Agent not found"
 * says neither why nor what to do. Any other 5xx (a runner's `machine.internal` too) is for the log, and the person
 * reads that it failed on our side.
 */
function untranslatedText(t: TFunction, error: ApiError): string {
  const told = error.status < 500 || (error.code.startsWith("machine.") && error.code !== "machine.internal");
  if (!told || !error.message) return t("common.ourSide");
  if (isGone(error)) return t("errors.said.gone");
  if (readsEnglish(t)) return error.message;
  if (error.status >= 500) return t("errors.said.computer");
  return t(error.status === 409 ? "errors.said.conflict" : "errors.said.input");
}

/** The language the person's words come from is English: a plain `t` with no details is one a test made. */
function readsEnglish(t: TFunction) {
  const line = (t as unknown as (key: string, o: object) => string | { usedLng?: string })("common.close", {
    returnDetails: true,
  });
  return typeof line === "string" || !line.usedLng || line.usedLng.startsWith("en");
}

/**
 * A 403 in the person's words: a code the app knows, else that they can't do this, never the server's sentence (a
 * code with a why worth saying gets a line in `KNOWN`). Never "ask an admin": the person may be one, and the refusal
 * may not be about their role.
 */
export const forbiddenText = (t: TFunction, error: ApiError, locale?: string): string =>
  knownErrorText(t, error, locale) ?? t("common.notAllowed");

/**
 * A sign-in, sign-up or reset Better Auth refused (`{ status, code, message }`, a block's kind on agentes.chat Cloud)
 * in the person's words: too many tries, a blocked account and the bot check by their codes, no answer (status 0, or
 * only the proxy's), else `untranslatedText`.
 */
export function authErrorText(
  t: TFunction,
  refusal: { status: number; code?: string; message: string } & RestrictionFacts,
): string {
  if (refusal.status === 429) return t("auth.tooManyTries");
  if (refusal.status === 0) return noAnswerText(t);
  const { kind, cloud } = refusal;
  const error = new ApiError(refusal.status, refusal.code ?? `http_${refusal.status}`, refusal.message, {
    kind,
    cloud,
  });
  return knownErrorText(t, error) ?? (noAnswer(error) ? noAnswerText(t) : untranslatedText(t, error));
}

type ProviderRefusal = "cancelled" | "linked" | "noEmail" | "expired" | "server" | "other";

/** Better Auth's codes for a provider sign-in that didn't finish (`/login?error=`), by what the person can do. */
const PROVIDER_REFUSALS: Record<string, ProviderRefusal> = {
  access_denied: "cancelled",
  account_not_linked: "linked",
  unable_to_link_account: "linked",
  account_already_linked_to_different_user: "linked",
  email_does_not_match: "linked",
  email_not_found: "noEmail",
  email_not_verified: "noEmail",
  state_mismatch: "expired",
  state_not_found: "expired",
  invalid_code: "expired",
  no_code: "expired",
  please_restart_the_process: "expired",
  invalid_callback_request: "expired",
  nonce_binding_missing: "expired",
  issuer_mismatch: "expired",
  issuer_missing: "expired",
  server_error: "server",
  internal_server_error: "server",
  unable_to_get_user_info: "server",
  oauth_provider_not_found: "server",
  no_callback_url: "server",
};

/**
 * A provider sign-in the server refused (its code on `/login?error=`), in the person's words, or null for a code the
 * apps don't know. `emails`: the server sends email, so an unconfirmed account can be confirmed (else only its password
 * signs in).
 */
export function providerRefusalText(t: TFunction, code: string, emails: boolean): string | null {
  if (code === ACCOUNT_NOT_LINKED && !emails) return t("auth.unconfirmedNoEmail");
  return knownErrorText(t, new ApiError(403, code, ""));
}

/** A provider sign-in that didn't finish: a code the apps know, else Better Auth's by what the person can do. */
export function signInRefusalText(t: TFunction, code: string, emails: boolean): string {
  const known = providerRefusalText(t, code, emails);
  if (known) return known;
  const refusal: ProviderRefusal = (Object.hasOwn(PROVIDER_REFUSALS, code) && PROVIDER_REFUSALS[code]) || "other";
  return t(`auth.refused.${refusal}`);
}

/**
 * Why a provider's return didn't connect: the code the server's callback sends back (`?connector_error=`,
 * `?github_app_error=`), or the API's own code when the app finished it (the desktop app's window).
 */
const OAUTH_RETURNS = {
  cancelled: "oauthReturn.cancelled",
  expired: "oauthReturn.expired",
  "oauth.link_expired": "oauthReturn.expired",
  used: "oauthReturn.used",
  "oauth.link_used": "oauthReturn.used",
  other_account: "oauthReturn.otherAccount",
  "oauth.other_account": "oauthReturn.otherAccount",
  not_allowed: "common.notAllowed",
  forbidden: "common.notAllowed",
  not_visible: "githubApp.notVisible",
  "github_app.not_visible": "githubApp.notVisible",
  other_workspace: "githubApp.otherWorkspace",
  "github_app.other_workspace": "githubApp.otherWorkspace",
  installed_outside: "githubApp.installedOutside",
  "github_app.installed_outside": "githubApp.installedOutside",
  owner_required: "githubApp.requested",
  "github_app.owner_required": "githubApp.requested",
  owner_unknown: "githubApp.ownerUnknown",
  "github_app.owner_unknown": "githubApp.ownerUnknown",
  "github_app.misconfigured": "githubApp.misconfigured",
  requested: "githubApp.requested",
} as const;

/**
 * A provider's return that didn't connect, by its code, in the person's words (any other code: it failed). `params`:
 * what the code names (`connector.misconfigured`, its `provider`).
 */
export const oauthReturnText = (t: TFunction, code: string, params?: Record<string, unknown>): string => {
  if (Object.hasOwn(OAUTH_RETURNS, code)) return t(OAUTH_RETURNS[code as keyof typeof OAUTH_RETURNS]);
  // A connector account's own refusal comes as its full code (`connector.other_account`).
  if (code.startsWith("connector.") && Object.hasOwn(KNOWN, code)) return t(KNOWN[code as keyof typeof KNOWN], params);
  return t("oauthReturn.failed");
};

/** A key the provider refused on its test call, as a dialog says it: why, its words, and the page that fixes it. */
export function keyRefusal(t: TFunction, error: unknown): { text: string; href: string; site: string } | null {
  if (!(error instanceof ApiError) || !KEY_REFUSALS.has(error.code ?? "")) return null;
  const { provider = "", said = "" } = (error.params ?? {}) as { provider?: string; said?: string };
  const maker = providerOf(provider);
  const site = (error.code === "provider_key_no_credit" ? maker?.credit : undefined) ?? maker?.site;
  const why = errorText(t, error);
  return {
    text: said ? `${endSentence(why)} ${t("settings.keySaid", { provider, said })}` : why,
    href: site ? `https://${site}` : "",
    site: site?.split("/")[0] ?? "",
  };
}

const KEY_REFUSALS = new Set(["provider_key_invalid", "provider_key_no_credit", "provider_key_denied"]);

/**
 * A password manager's refusal to connect (`vault.source.<code>`, ADR 0144) in that source's own words when the app
 * has them (`vault.source.<kind>.error.<code>`: 1Password's token, its one vault), else as `errorText` says it.
 */
export function vaultConnectRefusal(t: TFunction, kind: string, error: unknown, locale?: string): string {
  const code = errorCode(error)?.match(/^vault\.source\.(\w+)$/)?.[1];
  const say = t as unknown as (key: string, options: Record<string, unknown>) => string;
  return (code && say(`vault.source.${kind}.error.${code}`, { defaultValue: "" })) || errorText(t, error, locale);
}

/**
 * A failed request in the person's words: a code the app knows, a request too big, a refusal, no answer (offline or
 * the server out of reach), else `untranslatedText`. Never a raw error's own words ("Failed to fetch", "Bad Gateway").
 * `maxMb`: the most the caller's request may carry, said when the server or a proxy before it refuses its size.
 */
export function errorText(t: TFunction, error: unknown, locale?: string, { maxMb }: { maxMb?: number } = {}): string {
  if (error instanceof ApiError) {
    const known = knownErrorText(t, error, locale);
    if (known) return known;
    if (error.status === 413) return maxMb ? t("errors.tooLargeMax", { max: maxMb }) : t("errors.tooLarge");
    if (error.status === 403) return forbiddenText(t, error, locale);
  }
  if (noAnswer(error)) return noAnswerText(t);
  return error instanceof ApiError ? untranslatedText(t, error) : t("common.unknownError");
}

const KEY_FAILURES = new Set([
  "run.missing_credential",
  "run.credential_revoked",
  "run.credential_wrong_provider",
  "run.provider_account",
  "run.provider_daily_quota",
  "run.provider_no_credit",
  "run.provider_invalid_key",
  "run.provider_no_access",
]);

/**
 * A reply whose agent opened a picture or PDF its AI reads as text only through its connection (`meta.filesTextOnly`):
 * its fix is another AI, like a failed run's.
 */
export const FILES_TEXT_ONLY = "run.files_text_only";

export const filesTextOnlyOf = (meta: Record<string, unknown> | null | undefined) =>
  meta?.filesTextOnly === true ? FILES_TEXT_ONLY : null;

/**
 * The one thing to do about a failed run, by its code, for someone who can: another key (`keys`: who manages them),
 * another model or another account (the agent's owner or who manages agents). Null when nothing fixes it or it's
 * someone else's to do.
 */
export function failedRunFix(
  code: string | null | undefined,
  who: { keys: boolean; admin: boolean; owner: boolean },
): "useKey" | "changeModel" | "changeAccount" | null {
  if (
    code === "run.model_unlisted" ||
    code === "run.provider_model_unavailable" ||
    code === "run.provider_daily_quota" ||
    code === FILES_TEXT_ONLY
  )
    return who.admin || who.owner ? "changeModel" : null;
  if (code === "run.account_missing") return who.admin || who.owner ? "changeAccount" : null;
  return code && KEY_FAILURES.has(code) && who.keys ? "useKey" : null;
}

/** The screen of "Quem pensa" a model or account fix opens on. */
export const FIX_BRAIN_SCREEN = { changeModel: "model", changeAccount: "switch" } as const;

/**
 * A failed run's reason in the reader's words, from the server's code (`run.stuck`, `run.computer_failed`): null for
 * an unknown code or a plain `run.failed`, whose own text is all there is.
 */
export function runErrorText(t: TFunction, code: string | null | undefined, params?: Record<string, unknown>) {
  const key = code?.replace(/^run\./, "");
  if (!key || key === "failed") return null;
  const say = t as unknown as (key: string, options: Record<string, unknown>) => string;
  return say(`agentPage.activity.errors.${key}`, { ...params, defaultValue: "" }) || null;
}

/**
 * A failed run's stored text when it can stand as its reason: never a bare code (`unsupported`, `not_allowed`), which
 * says nothing to a person; null then, and the line says only that it couldn't answer.
 */
export const runErrorWords = (error: string | null | undefined): string | null =>
  error && !/^[a-z][a-z0-9]*(?:[_.][a-z0-9]+)*$/.test(error.trim()) ? error : null;

/**
 * A failed run's reason to go on a sentence already begun: its first letter in lower case, except where it opens with a
 * name it was given (`params`: the provider, "Gemini"), which keeps its capital.
 */
export function reasonAsRest(why: string, params: Record<string, unknown> | undefined, locale?: string) {
  const reason = why.replace(/\.$/, "");
  const named = Object.values(params ?? {}).some((v) => typeof v === "string" && v !== "" && reason.startsWith(v));
  return named ? reason : lowerFirst(reason, locale);
}

/**
 * A failed run as one line for the conversation: a restriction in its words, a computer that stayed busy, else
 * "couldn't answer" with the reason going on as part of the sentence. Null when no reason has words.
 */
export function runFailureLine(
  t: TFunction,
  agent: string,
  failure: { code?: string | null; params?: Record<string, unknown> },
  locale?: string,
): string | null {
  const refusal = restrictionLine(t, failure.code, failure.params);
  if (refusal) return t("channel.runRefused", { agent, reason: refusal });
  if (failure.code === "run.computer_busy") return t("channel.runBusy", { agent });
  const why = runErrorText(t, failure.code, failure.params);
  return why ? t("channel.runFailed", { agent, reason: reasonAsRest(why, failure.params, locale) }) : null;
}
