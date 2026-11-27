import middy from '@middy/core';
import httpJsonBodyParser from '@middy/http-json-body-parser';
import httpErrorHandler from '@middy/http-error-handler';
import createError from 'http-errors';
import { Logger } from '@aws-lambda-powertools/logger';
import Decimal from 'decimal.js';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';

const logger = new Logger();

interface QuotePayload {
  tenantId: string;
  coverageAmount: string;
  riskFactor: string;
}

// type para evitar el "as QuotePayload"
type ParsedEvent = Omit<APIGatewayProxyEvent, 'body'> & { body: QuotePayload };

const baseHandler = async (
  event: ParsedEvent,
): Promise<APIGatewayProxyResult> => {
  const { tenantId, coverageAmount, riskFactor } = event.body;

  if (!tenantId || !coverageAmount || !riskFactor) {
    throw new createError.BadRequest('Missing required quote fields');
  }

  // Calculation with exact decimal precision (no floating-point errors)
  const coverage = new Decimal(coverageAmount);
  const factor = new Decimal(riskFactor);
  const estimatedPremium = coverage.mul(factor).toDecimalPlaces(2);

  logger.info('Quote request validated', {
    tenantId,
    estimatedPremium: estimatedPremium.toString(),
  });

  return {
    statusCode: 202,
    body: JSON.stringify({
      status: 'PENDING',
      tenantId,
      estimatedPremium: estimatedPremium.toString(),
    }),
  };
};

export const handler = middy<ParsedEvent, APIGatewayProxyResult>(baseHandler)
  .use(httpJsonBodyParser())
  .use(httpErrorHandler());
