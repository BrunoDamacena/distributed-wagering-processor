export interface QueueDelivery {
  brokerMessageId: string;
  receiptHandle: string;
  body: string;
  groupId?: string;
  receiveCount: number;
}
export interface RequestQueue {
  receive(signal: AbortSignal): Promise<QueueDelivery | undefined>;
  acknowledge(delivery: QueueDelivery): Promise<void>;
  changeVisibility(delivery: QueueDelivery, seconds: number): Promise<void>;
  deadLetter(delivery: QueueDelivery, failureCode: string): Promise<void>;
}
export const REQUEST_QUEUE = Symbol('REQUEST_QUEUE');
