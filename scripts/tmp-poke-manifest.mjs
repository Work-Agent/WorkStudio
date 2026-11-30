import COS from 'cos-nodejs-sdk-v5';

const Bucket = 'proxy-1301618848';
const Region = 'ap-hongkong';
const Key = 'data/latest.json';

const cos = new COS({
  SecretId: process.env.COS_SECRET_ID,
  SecretKey: process.env.COS_SECRET_KEY,
});

const version = process.env.VERSION;
if (!version) throw new Error('VERSION 未设置');

const read = () =>
  new Promise((resolve, reject) => {
    cos.getObject({ Bucket, Region, Key }, (err, data) =>
      err ? reject(err) : resolve(JSON.parse(data.Body.toString())),
    );
  });

const write = (body) =>
  new Promise((resolve, reject) => {
    cos.putObject(
      {
        Bucket,
        Region,
        Key,
        Body: body,
        ContentType: 'application/json',
        ACL: 'public-read',
        Headers: { 'Cache-Control': 'no-store' },
      },
      (err) => (err ? reject(err) : resolve()),
    );
  });

const manifest = await read();
console.log('before:', manifest.version, manifest.tag);
manifest.version = version;
await write(JSON.stringify(manifest, null, 2));
console.log('after:', manifest.version, manifest.tag);
