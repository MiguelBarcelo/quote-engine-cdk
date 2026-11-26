import * as path from 'path';
import { Duration } from 'aws-cdk-lib';
import { Runtime, Tracing } from 'aws-cdk-lib/aws-lambda';
import {
  NodejsFunction,
  NodejsFunctionProps,
} from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface InstrumentedFunctionProps {
  entry: string;
  handler?: string;
  serviceName: string;
  environment?: Record<string, string>;
  timeout?: Duration;
  memorySize?: number;
}

export class InstrumentedFunction extends Construct {
  public readonly fn: NodejsFunction;

  constructor(scope: Construct, id: string, props: InstrumentedFunctionProps) {
    super(scope, id);

    // 1. Explicit LogGroup with controlled retention (avoids infinite costs in CloudWatch)
    const logGroup = new LogGroup(this, 'LogGroup', {
      retention: RetentionDays.ONE_WEEK,
    });

    // 2. Lambda packaged with esbuild + Powertools + X-Ray Tracing enabled
    this.fn = new NodejsFunction(this, 'Handler', {
      entry: path.resolve(props.entry),
      handler: props.handler ?? 'handler',
      runtime: Runtime.NODEJS_22_X,
      memorySize: props.memorySize ?? 256,
      timeout: props.timeout ?? Duration.seconds(10),
      tracing: Tracing.ACTIVE, // AWS X-Ray
      logGroup,
      bundling: {
        minify: true,
        sourceMap: true,
        externalModules: ['@aws-sdk/*'], // Use the SDK v3 included in the Lambda runtime
      },
      environment: {
        NODE_OPTIONS: '--enable-source-maps',
        POWERTOOLS_SERVICE_NAME: props.serviceName,
        POWERTOOLS_METRICS_NAMESPACE: 'InsuranceQuoteEngine',
        LOG_LEVEL: 'INFO',
        ...props.environment,
      },
    });
  }
}
