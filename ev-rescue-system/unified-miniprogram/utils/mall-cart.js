// utils/mall-cart.js
// 购物车本地存储：未登录也可加购，结算时再校验登录与地址
const CART_KEY = 'mall_cart'

function readCart() {
  try {
    const list = wx.getStorageSync(CART_KEY)
    return Array.isArray(list) ? list : []
  } catch (e) {
    return []
  }
}

function writeCart(list) {
  try { wx.setStorageSync(CART_KEY, list) } catch (e) {}
}

function cartCount() {
  return readCart().reduce((sum, it) => sum + Number(it.quantity || 0), 0)
}

// 加入购物车：同商品累加，不超过库存
function addToCart(product, quantity) {
  const list = readCart()
  const exist = list.find(it => Number(it.product_id) === Number(product.id))
  const qty = Math.max(1, Number(quantity) || 1)
  if (exist) {
    exist.quantity = Math.min(Number(product.stock || 0), Number(exist.quantity) + qty)
    exist.selected = true
  } else {
    list.push({
      product_id: product.id,
      name: product.name,
      cover: product.cover || (product.images && product.images[0]) || '',
      price: Number(product.price),
      stock: Number(product.stock || 0),
      quantity: Math.min(Number(product.stock || 0), qty),
      selected: true
    })
  }
  writeCart(list)
  return list
}

function updateQuantity(productId, quantity) {
  const list = readCart()
  const item = list.find(it => Number(it.product_id) === Number(productId))
  if (!item) return list
  item.quantity = Math.max(1, Math.min(Number(item.stock || 999), Number(quantity) || 1))
  writeCart(list)
  return list
}

function toggleSelect(productId) {
  const list = readCart()
  const item = list.find(it => Number(it.product_id) === Number(productId))
  if (item) item.selected = !item.selected
  writeCart(list)
  return list
}

function toggleSelectAll(selected) {
  const list = readCart().map(it => ({ ...it, selected }))
  writeCart(list)
  return list
}

function removeItems(productIds) {
  const ids = productIds.map(Number)
  const list = readCart().filter(it => !ids.includes(Number(it.product_id)))
  writeCart(list)
  return list
}

// 下单成功后清除已购买的购物车项
function clearPurchased(items) {
  const ids = (items || []).map(it => Number(it.product_id))
  return removeItems(ids)
}

module.exports = {
  readCart, writeCart, cartCount, addToCart, updateQuantity,
  toggleSelect, toggleSelectAll, removeItems, clearPurchased
}
