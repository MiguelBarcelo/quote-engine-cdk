import middy from '@middy/core';
import httpJsonBodyParser from '@middy/http-json-body-parser';
import httpErrorHandler from '@middy/http-error-handler';
import createError from 'http-errors';
import { Logger } from '@aws-lambda-powertools/logger';
import { Tracer } from '@aws-lambda-powertools/tracer';
import { captureLambdaHandler } from '@aws-lambda-powertools/tracer/middleware';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import Decimal from 'decimal.js';
import { randomUUID } from 'crypto';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';

const logger = new Logger();
const tracer = new Tracer();

// Clients instrumented with X-Ray Tracer
const ebClient = tracer.captureAWSv3Client(new EventBridgeClient({}));
const ddbDocClient = DynamoDBDocumentClient.from(
  tracer.captureAWSv3Client(new DynamoDBClient({})),
);

interface QuotePayload {
  tenantId: string;
  coverageAmount: string;
  riskFactor: string;
}

// type para evitar el "as QuotePayload"
type ParsedEvent = Omit<APIGatewayProxyEvent, 'body'> & {
  body?: Partial<QuotePayload>;
};

const baseHandler = async (
  event: ParsedEvent,
): Promise<APIGatewayProxyResult> => {
  const { tenantId, coverageAmount, riskFactor } = event.body ?? {};

  if (!tenantId || !coverageAmount || !riskFactor) {
    throw new createError.BadRequest('Missing required quote fields');
  }

  // Calculation with exact decimal precision (no floating-point errors)
  const quoteId = randomUUID();
  const coverage = new Decimal(coverageAmount);
  const factor = new Decimal(riskFactor);
  const estimatedPremium = coverage.mul(factor).toDecimalPlaces(2).toString();

  // Label the X-Ray trace with the tenantId (multi-tenant observability)
  tracer.putAnnotation('tenantId', tenantId);
  tracer.putAnnotation('quoteId', quoteId);

  // Save initial PENDING state in DynamoDB (isolation by tenantId as PK)
  await ddbDocClient.send(
    new PutCommand({
      TableName: process.env.QUOTES_TABLE_NAME!,
      Item: {
        PK: `TENANT#${tenantId}`,
        SK: `QUOTES#${quoteId}`,
        quoteId,
        tenantId,
        coverageAmount: coverage.toString(),
        riskFactor: factor.toString(),
        estimatedPremium,
        status: 'PENDING',
        createdAt: new Date().toISOString(),
      },
    }),
  );

  // Publish QuoteRequested event to EventBridge
  await ebClient.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: process.env.EVENT_BUS_NAME!,
          Source: 'insurance.quote-engine',
          DetailType: 'QuoteRequested',
          Detail: JSON.stringify({
            quoteId,
            tenantId,
            coverageAmount: coverage.toString(),
            riskFactor: factor.toString(),
            estimatedPremium,
          }),
        },
      ],
    }),
  );

  logger.info('Quote request persisted and event published', {
    quoteId,
    tenantId,
    estimatedPremium,
  });

  return {
    statusCode: 202,
    body: JSON.stringify({
      quoteId,
      status: 'PENDING',
      tenantId,
      estimatedPremium,
    }),
  };
};

export const handler = middy<ParsedEvent, APIGatewayProxyResult>(baseHandler)
  .use(captureLambdaHandler(tracer))
  .use(httpJsonBodyParser())
  .use(httpErrorHandler());
