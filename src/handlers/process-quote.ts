import {
  BatchProcessor,
  EventType,
  processPartialResponse,
} from '@aws-lambda-powertools/batch';
import { Logger } from '@aws-lambda-powertools/logger';
import { Tracer } from '@aws-lambda-powertools/tracer';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';
import { SQSEvent, SQSRecord, Context } from 'aws-lambda';
import Decimal from 'decimal.js';

const logger = new Logger();
const tracer = new Tracer();
const processor = new BatchProcessor(EventType.SQS);

const ddbDocClient = DynamoDBDocumentClient.from(
  tracer.captureAWSv3Client(new DynamoDBClient({})),
);
const s3Client = tracer.captureAWSv3Client(new S3Client({}));
const snsClient = tracer.captureAWSv3Client(new SNSClient({}));

interface QuoteRequestedEvent {
  detail: {
    quoteId: string;
    tenantId: string;
    coverageAmount: string;
    riskFactor: string;
    estimatedPremium: string;
  };
}

const recordHandler = async (record: SQSRecord): Promise<void> => {
  const eventBridgeEnvelope = JSON.parse(record.body) as QuoteRequestedEvent;
  const { quoteId, tenantId, estimatedPremium } = eventBridgeEnvelope.detail;

  // Final calculation of taxes/commmission with decimal precision (e.g. 16% VAT)
  const base = new Decimal(estimatedPremium);
  const tax = base.mul('0.16').toDecimalPlaces(2);
  const finalPremium = base.plus(tax).toDecimalPlaces(2).toString();

  const certificateKey = `tenants/${tenantId}/quotes/${quoteId}.json`;

  // Save receipt in private S3 bucket
  await s3Client.send(
    new PutObjectCommand({
      Bucket: process.env.DOCUMENTS_BUCKET_NAME!,
      Key: certificateKey,
      ContentType: 'application/json',
      Body: JSON.stringify({
        quoteId,
        tenantId,
        basePremium: base.toString(),
        tax: tax.toString(),
        finalPremium,
        issuedAt: new Date().toISOString(),
      }),
    }),
  );

  // Update status to QUOTED in DynamoDB
  await ddbDocClient.send(
    new UpdateCommand({
      TableName: process.env.QUOTES_TABLE_NAME!,
      Key: { PK: `TENANT#${tenantId}`, SK: `QUOTE#${quoteId}` },
      UpdateExpression:
        'SET #status = :status, finalPremium = :finalPremium, documentKey = :documentKey',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':status': 'QUOTED',
        ':finalPremium': finalPremium,
        ':documentKey': certificateKey,
      },
    }),
  );

  // Notify via SNS
  await snsClient.send(
    new PublishCommand({
      TopicArn: process.env.QUOTE_READY_TOPIC_ARN!,
      Subject: `Quote Ready: ${quoteId}`,
      Message: JSON.stringify({
        quoteId,
        tenantId,
        finalPremium,
        certificateKey,
      }),
    }),
  );

  logger.info('Quote processed successfully', {
    quoteId,
    tenantId,
    finalPremium,
  });
};

export const handler = async (event: SQSEvent, context: Context) =>
  processPartialResponse(event, recordHandler, processor, { context });
