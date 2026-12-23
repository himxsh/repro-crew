### Current Behavior

`hasTag(['a', 'b'], 'a')` returns false, but the tag is in the list.

```js
hasTag(['a', 'b'], 'a'); // Expected: true, Actual: false
```

### Expected Behavior

When the list contains the tag, `hasTag` should return true, even when the tag is the first element.
