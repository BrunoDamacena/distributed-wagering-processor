#!/bin/sh
set -eu
awslocal sqs create-queue --queue-name wager-transactions-dlq.fifo --attributes '{"FifoQueue":"true","ContentBasedDeduplication":"false","MessageRetentionPeriod":"1209600"}'
DLQ_URL=$(awslocal sqs get-queue-url --queue-name wager-transactions-dlq.fifo --query QueueUrl --output text)
DLQ_ARN=$(awslocal sqs get-queue-attributes --queue-url "$DLQ_URL" --attribute-names QueueArn --query Attributes.QueueArn --output text)
export DLQ_ARN
python3 - <<'PYTHON'
import json, os
with open('/tmp/request-queue-attributes.json', 'w') as attributes:
    json.dump({
        'FifoQueue': 'true', 'ContentBasedDeduplication': 'false',
        'VisibilityTimeout': '60', 'ReceiveMessageWaitTimeSeconds': '20',
        'MessageRetentionPeriod': '345600',
        'RedrivePolicy': json.dumps({'deadLetterTargetArn': os.environ['DLQ_ARN'], 'maxReceiveCount': '5'})
    }, attributes)
PYTHON
awslocal sqs create-queue --queue-name wager-transactions.fifo --attributes file:///tmp/request-queue-attributes.json
awslocal sqs create-queue --queue-name wager-events.fifo --attributes '{"FifoQueue":"true","ContentBasedDeduplication":"false","MessageRetentionPeriod":"345600"}'
touch /tmp/queues-ready
