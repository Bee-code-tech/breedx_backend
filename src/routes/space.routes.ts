import { Router } from 'express';
import {
  addMaterials,
  createCourse,
  createSpace,
  deleteCourse,
  deleteSpace,
  getSpace,
  inviteMembers,
  joinSpace,
  leaveSpace,
  listSpaces,
  previewInvite,
  publicInvite,
  removeMaterial,
  removeMember,
  renameMaterial,
  setMemberRole,
  updateCourse,
  updateSpace,
} from '../controllers/space.controller';
import {
  addEntry,
  getSchedule,
  hideFromHome,
  removeEntry,
  saveAll,
  setPrefs,
  setHomeSpace,
  updateEntry,
} from '../controllers/schedule.controller';
import {
  completeMaterialUpload,
  getMaterialContent,
  saveMaterialToLibrary,
  startMaterialUpload,
} from '../controllers/spaceMaterial.controller';
import {
  createAnnouncement,
  deleteAnnouncement,
  deleteReply,
  listAnnouncements,
  listReplies,
  postReply,
  reactToAnnouncement,
  updateAnnouncement,
} from '../controllers/announcement.controller';
import {
  activityClose,
  activityIdea,
  activityIdeaVote,
  activityVote,
  brainstormCancel,
  brainstormPoll,
  brainstormPrompt,
  brainstormSuggest,
  brainstormEnd,
  brainstormList,
  brainstormInvite,
  brainstormRespond,
  brainstormStart,
  getChat,
  getChatInbox,
  getChatMembers,
  getChatPeople,
  getUnreadChats,
  muteChat,
  openDirect,
  patchChatMessage,
  postChatMessage,
  reactChatMessage,
  readChat,
  removeChatMessage,
  startChatUpload,
  syncChat,
  updateChatSettings,
} from '../controllers/chat.controller';
import { protect } from '../middleware/auth';
import { refreshLimiter } from '../middleware/rateLimit';

const router = Router();

// Public: what an invite link shows before signing in
router.get('/public/:code', publicInvite);

router.use(protect);

// Fixed paths before /:slug so they're never read as a slug
router.get('/', listSpaces);
router.post('/', refreshLimiter, createSpace);
router.get('/invite/:code', previewInvite);
router.get('/chat/unread', getUnreadChats);
router.get('/chat/inbox', getChatInbox);
router.get('/chat/people', getChatPeople);
router.post('/chat/direct', openDirect);
router.post('/invite/:code/join', refreshLimiter, joinSpace);

router.get('/:slug', getSpace);
router.patch('/:slug', updateSpace);
router.delete('/:slug', deleteSpace);
router.post('/:slug/leave', leaveSpace);

router.post('/:slug/invites', refreshLimiter, inviteMembers);
router.patch('/:slug/members/:memberId', setMemberRole);
router.delete('/:slug/members/:memberId', removeMember);

router.post('/:slug/courses', createCourse);
router.patch('/:slug/courses/:courseId', updateCourse);
router.delete('/:slug/courses/:courseId', deleteCourse);

router.post('/:slug/materials', addMaterials);
// Course materials as real files: start → browser PUTs to uploadUrl → complete
router.post('/:slug/courses/:courseId/uploads', refreshLimiter, startMaterialUpload);
router.post('/:slug/materials/:materialId/complete', completeMaterialUpload);
router.get('/:slug/materials/:materialId/content', getMaterialContent);
router.post('/:slug/materials/:materialId/save', saveMaterialToLibrary);
router.patch('/:slug/materials/:materialId', renameMaterial);
router.delete('/:slug/materials/:materialId', removeMaterial);

router.get('/:slug/announcements', listAnnouncements);
router.post('/:slug/announcements', refreshLimiter, createAnnouncement);
router.patch('/:slug/announcements/:id', updateAnnouncement);
router.delete('/:slug/announcements/:id', deleteAnnouncement);
router.put('/:slug/announcements/:id/reaction', reactToAnnouncement);
router.get('/:slug/announcements/:id/replies', listReplies);
router.post('/:slug/announcements/:id/replies', postReply);
router.delete('/:slug/announcements/:id/replies/:replyId', deleteReply);

// Group chat. Live traffic goes over Socket.IO; these load history and stand in when it's down
router.get('/:slug/chat', getChat);
router.get('/:slug/chat/members', getChatMembers);
router.get('/:slug/chat/sync', syncChat);
router.get('/:slug/chat/brainstorms', brainstormList);
router.post('/:slug/chat/messages', postChatMessage);
router.patch('/:slug/chat/messages/:id', patchChatMessage);
router.delete('/:slug/chat/messages/:id', removeChatMessage);
router.put('/:slug/chat/messages/:id/reaction', reactChatMessage);
router.post('/:slug/chat/read', readChat);
router.patch('/:slug/chat/settings', updateChatSettings);
router.put('/:slug/chat/mute', muteChat);
router.post('/:slug/chat/uploads', startChatUpload);
router.post('/:slug/chat/brainstorm/invite', brainstormInvite);
router.post('/:slug/chat/brainstorm/respond', brainstormRespond);
router.post('/:slug/chat/brainstorm/start', brainstormStart);
router.post('/:slug/chat/brainstorm/end', brainstormEnd);
router.post('/:slug/chat/brainstorm/polls', brainstormPoll);
router.post('/:slug/chat/brainstorm/prompts', brainstormPrompt);
router.post('/:slug/chat/brainstorm/suggest', brainstormSuggest);
router.post('/:slug/chat/activity/:messageId/vote', activityVote);
router.post('/:slug/chat/activity/:messageId/ideas', activityIdea);
router.post('/:slug/chat/activity/:messageId/ideas/:ideaId/vote', activityIdeaVote);
router.post('/:slug/chat/activity/:messageId/close', activityClose);
router.delete('/:slug/chat/brainstorm/invite', brainstormCancel);

router.get('/:slug/schedule', getSchedule);
router.post('/:slug/schedule', addEntry);
// Before /:entryId so it isn't read as an entry id
router.put('/:slug/schedule/classes', saveAll('class'));
router.put('/:slug/schedule/exams', saveAll('exam'));
router.put('/:slug/schedule/tests', saveAll('test'));
router.put('/:slug/schedule/study', saveAll('study'));
router.patch('/:slug/schedule/prefs', setPrefs);
router.patch('/:slug/schedule/:entryId', updateEntry);
router.delete('/:slug/schedule/:entryId', removeEntry);
router.put('/:slug/home', setHomeSpace);
router.delete('/:slug/home', hideFromHome);

export default router;
