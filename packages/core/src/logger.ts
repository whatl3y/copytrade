import bunyan from 'bunyan';
import config from './config';

const log = bunyan.createLogger({
  name: 'copytrade',
  level: config.logger.level as bunyan.LogLevel,
});

export default log;
