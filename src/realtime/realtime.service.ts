import { Injectable, Logger } from '@nestjs/common';
import { RealtimeGateway } from './realtime.gateway';

@Injectable()
export class RealtimeService {
  private readonly logger = new Logger(RealtimeService.name);

  constructor(private readonly gateway: RealtimeGateway) {}

  // 1. Listing Moderation Result (sent privately to listing author only)
  emitListingModerated(
    userId: string,
    data: {
      listingId: string;
      status: string;
      decision: string;
      reasons: string[];
    },
  ) {
    try {
      this.gateway.server.to(`user:${userId}`).emit('listing:moderated', data);
    } catch (err) {
      this.logger.error('Failed to emit listing:moderated', err);
    }
  }

  // 2. Listing Interest (sent to listing owner & active interest-modal viewers only)
  emitInterestUpdated(
    ownerId: string,
    data: {
      listingId: string;
      interestScore: number;
      action: 'ADD' | 'REMOVE';
      user?: any;
    },
  ) {
    try {
      this.gateway.server.to(`user:${ownerId}`).emit('listing:interest_updated', data);
      this.gateway.server.to(`listing:${data.listingId}`).emit('listing:interest_updated', data);
    } catch (err) {
      this.logger.error('Failed to emit listing:interest_updated', err);
    }
  }

  // 2b. Listing Contact Request (sent to listing owner & active contact-request-modal viewers only)
  emitContactRequestUpdated(
    ownerId: string,
    data: {
      listingId: string;
      contactRequestCount: number;
      action: 'ADD' | 'REMOVE';
      user?: any;
    },
  ) {
    try {
      this.gateway.server
        .to(`user:${ownerId}`)
        .emit('listing:contact_request_updated', data);
      this.gateway.server
        .to(`listing:${data.listingId}`)
        .emit('listing:contact_request_updated', data);
    } catch (err) {
      this.logger.error('Failed to emit listing:contact_request_updated', err);
    }
  }

  // 3. Messaging
  emitNewMessage(participantIds: string[], message: any) {
    try {
      // Emit to conversation room (for clients currently in this conversation)
      this.gateway.server
        .to(`conversation:${message.conversationId}`)
        .emit('message:new', message);

      // Emit to each participant's personal room (for conversation list, badge, etc.)
      for (const pId of participantIds) {
        this.gateway.server.to(`user:${pId}`).emit('message:new', message);
        this.gateway.server.to(`user:${pId}`).emit('conversation:updated', {
          conversationId: message.conversationId,
          lastMessage: message,
        });
      }
    } catch (err) {
      this.logger.error('Failed to emit message:new', err);
    }
  }

  emitConversationRead(conversationId: string, userId: string) {
    try {
      this.gateway.server
        .to(`conversation:${conversationId}`)
        .emit('conversation:read', { conversationId, userId });
    } catch (err) {
      this.logger.error('Failed to emit conversation:read', err);
    }
  }

  emitUnreadMessagesCount(userId: string, unreadCount: number) {
    try {
      this.gateway.server.to(`user:${userId}`).emit('messages:unread_count', { unreadCount });
    } catch (err) {
      this.logger.error('Failed to emit messages:unread_count', err);
    }
  }

  // 5. Notifications
  emitNewNotification(userId: string, notification: any, unreadCount?: number) {
    try {
      this.gateway.server.to(`user:${userId}`).emit('notification:new', notification);
      if (typeof unreadCount === 'number') {
        this.gateway.server
          .to(`user:${userId}`)
          .emit('notification:unread_count', { unreadCount });
      }
    } catch (err) {
      this.logger.error('Failed to emit notification:new', err);
    }
  }

  emitNotificationUnreadCount(userId: string, unreadCount: number) {
    try {
      this.gateway.server
        .to(`user:${userId}`)
        .emit('notification:unread_count', { unreadCount });
    } catch (err) {
      this.logger.error('Failed to emit notification:unread_count', err);
    }
  }

  // 6. Forum Post AI Moderation Result (sent privately to post author only)
  emitForumPostModerated(
    userId: string,
    data: {
      forumPostId: string;
      status: string;
      decision: string;
      reasons: string[];
    },
  ) {
    try {
      this.gateway.server.to(`user:${userId}`).emit('forum_post:moderated', data);
    } catch (err) {
      this.logger.error('Failed to emit forum_post:moderated', err);
    }
  }

  // 7. Gamification Score Events (Quest Completion & Violation Penalties)
  emitGamificationScoreEvent(userId: string, data: any) {
    try {
      this.gateway.server
        .to(`user:${userId}`)
        .emit('gamification:score_event', data);
    } catch (err) {
      this.logger.error('Failed to emit gamification:score_event', err);
    }
  }
}
