import { SafeResourceUrl } from '@angular/platform-browser';

export type BubbleMessageStatus = 'sending' | 'sent' | 'delivered' | 'read' | 'error';
export type BubbleDirection = 'outgoing' | 'incoming' | 'system';
export type BubblePayloadType = 'text' | 'image' | 'pdf' | 'file';
export type BubbleStackPosition = 'single' | 'first' | 'middle' | 'last';
export type BubbleAttachmentKind = 'image' | 'pdf' | 'audio' | 'video' | 'doc' | 'unknown';

export interface ChatBubbleReplyRef {
    id: string;
    senderName: string;
    previewText: string;
}

export interface ChatBubbleAttachment {
    id: string;
    kind: BubbleAttachmentKind;
    name: string;
    mime: string;
    sizeBytes: number;
    sizeLabel: string;
    pageCount?: number;
    previewUrl?: SafeResourceUrl;
    rawBlobUrl?: string;
    loading?: boolean;
    error?: string;
}

export interface ChatBubbleMessage {
    id: string;
    senderId: string;
    senderName?: string;
    timestamp: Date;
    status: BubbleMessageStatus;
    direction: BubbleDirection;
    type: BubblePayloadType;
    text?: string;
    replyTo?: ChatBubbleReplyRef;
    attachments?: ChatBubbleAttachment[];
    encrypted?: boolean;
    stackPosition?: BubbleStackPosition;
    dateSeparator?: string;
}

export interface LightboxMediaPayload {
    name: string;
    mime: string;
    sizeLabel: string;
    kind: 'image' | 'pdf' | 'audio' | 'video' | 'text';
    safeUrl?: SafeResourceUrl;
    rawBlobUrl?: string;
    textContent?: string;
    sha256?: string;
    allowDownload?: boolean;
}
