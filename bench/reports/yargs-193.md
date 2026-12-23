# Empty array values being ignored

Hi!

I have a program that passes positional arguments to another program, and discovered that empty strings are removed from the final array.

The folowing code: 
```js
var yargs = require('yargs');

var argv = yargs
    .options('A', {
        type: 'array'
    }).argv;

console.log(argv.A);
```

```shell
node .\index.js -A=test1 -A= -A=test3 -A= 
```

Outputs:
```js
[ 'test1', 'test3' ]
```

Expected:
```js
[ 'test1', '', 'test3', '' ]
```

Versions:
yargs: 13.3.0
yargs-parser: 13.1.1
