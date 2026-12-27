import { Component, EventEmitter, Input, Output, SecurityContext } from '@angular/core';
import { CommonModule } from '@angular/common';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { ChatBubbleAttachment, ChatBubbleMessage } from './chat-bubble.models';

@Component({
    selector: 'app-chat-bubble',
    standalone: true,
    imports: [CommonModule],
    templateUrl: './chat-bubble.component.html',
    styleUrls: ['./chat-bubble.component.scss']
})
export class ChatBubbleComponent {
    @Input({ required: true }) message!: ChatBubbleMessage;
    @Input() allowDownload = false;

    @Output() previewAttachment = new EventEmitter<{ message: ChatBubbleMessage; attachment: ChatBubbleAttachment }>();
    @Output() downloadAttachment = new EventEmitter<{ message: ChatBubbleMessage; attachment: ChatBubbleAttachment }>();
    @Output() retryAttachment = new EventEmitter<{ message: ChatBubbleMessage; attachment: ChatBubbleAttachment }>();

    constructor(private sanitizer: DomSanitizer) {}

    get isStacked(): boolean {
        return this.message.stackPosition === 'first' || this.message.stackPosition === 'middle';
    }

    get showTail(): boolean {
        return !this.message.stackPosition || this.message.stackPosition === 'single' || this.message.stackPosition === 'last';
    }

    get imageAttachments(): ChatBubbleAttachment[] {
        return (this.message.attachments || []).filter((a) => a.kind === 'image');
    }

    get nonImageAttachments(): ChatBubbleAttachment[] {
        return (this.message.attachments || []).filter((a) => a.kind !== 'image');
    }

    get isImageOnlyNoCaption(): boolean {
        return this.imageAttachments.length > 0 && !this.message.text?.trim() && this.nonImageAttachments.length === 0;
    }

    formatRichText(raw?: string): SafeHtml {
        const text = raw || '';
        if (!text) return '';
        const escaped = text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');

        const withCode = escaped
            .replace(/```([\s\S]*?)```/g, '<pre class="cb-code-block"><code>$1</code></pre>')
            .replace(/`([^`]+)`/g, '<code class="cb-inline-code">$1</code>')
            .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
            .replace(/\*([^*]+)\*/g, '<em>$1</em>')
            .replace(
                /(https?:\/\/[^\s<]+)/g,
                '<a href="$1" target="_blank" rel="noopener noreferrer" class="cb-link">$1</a>'
            )
            .replace(/\n/g, '<br>');

        return this.sanitizer.sanitize(SecurityContext.HTML, withCode) || '';
    }
}
